// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Built-in deterministic three-way set-union [`SyncHandler`] for `.xmp` image metadata sidecars
//! ([`XmpTagMergeHandler`]).
//!
//! When two devices concurrently add or remove hierarchical image tags on the same `.xmp` sidecar,
//! [`XmpTagMergeHandler`] computes a commutative three-way tag-set merge while preserving unrelated
//! XMP properties (such as `xmp:Rating`, `dc:description`, or Lightroom adjustments). When either
//! side contains malformed/non-XMP XML or both sides divergently modified non-tag XMP properties,
//! it falls back safely to [`BinaryAtomicHandler::keep_both`] so zero metadata is lost.

use stratomicon_library::{
    extract_tags_from_xmp_bytes, has_non_tag_xmp_difference, merge_tag_sets, update_xmp_packet_tags,
};

use crate::sync::error::SyncError;
use crate::sync::handler::{AcknowledgedMeta, ReconcileInput, ReconcileResult, SyncHandler};
use crate::sync::handlers_builtin::BinaryAtomicHandler;

/// Stable handler identifier reported by [`XmpTagMergeHandler::id`].
pub const XMP_TAG_MERGE_HANDLER_ID: &str = "xmp-tag-merge";

/// Minimal empty-tag XMP packet emitted when three-way merge clears all tags on a tag-only sidecar.
const EMPTY_MERGED_XMP_PACKET: &[u8] = b"<?xpacket begin=\"\xEF\xBB\xBF\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n  <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n    <rdf:Description rdf:about=\"\"/>\n  </rdf:RDF>\n</x:xmpmeta>\n<?xpacket end=\"w\"?>\n";

/// Built-in [`SyncHandler`] executing commutative three-way hierarchical tag merges for `.xmp` files.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct XmpTagMergeHandler;

impl XmpTagMergeHandler {
    /// Creates a new [`XmpTagMergeHandler`].
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl SyncHandler for XmpTagMergeHandler {
    fn id(&self) -> &str {
        XMP_TAG_MERGE_HANDLER_ID
    }

    fn reconcile(&self, input: ReconcileInput<'_>) -> Result<ReconcileResult, SyncError> {
        if input.local == input.remote {
            return Ok(ReconcileResult::Merged {
                acknowledged_meta: AcknowledgedMeta::from_bytes(input.local),
                bytes: input.local.to_vec(),
            });
        }
        if input.baseline == Some(input.local) {
            return Ok(ReconcileResult::Merged {
                acknowledged_meta: AcknowledgedMeta::from_bytes(input.remote),
                bytes: input.remote.to_vec(),
            });
        }
        if input.baseline == Some(input.remote) {
            return Ok(ReconcileResult::Merged {
                acknowledged_meta: AcknowledgedMeta::from_bytes(input.local),
                bytes: input.local.to_vec(),
            });
        }

        let Ok(local_extracted) = extract_tags_from_xmp_bytes(input.local) else {
            return BinaryAtomicHandler::keep_both().reconcile(input);
        };
        let Ok(remote_extracted) = extract_tags_from_xmp_bytes(input.remote) else {
            return BinaryAtomicHandler::keep_both().reconcile(input);
        };
        let base_tags = match input.baseline {
            Some(base_bytes) => match extract_tags_from_xmp_bytes(base_bytes) {
                Ok(extracted) => extracted.tags,
                Err(_) => return BinaryAtomicHandler::keep_both().reconcile(input),
            },
            None => Vec::new(),
        };

        let Some(template_bytes) =
            select_non_tag_template(input.baseline, input.local, input.remote)
        else {
            return BinaryAtomicHandler::keep_both().reconcile(input);
        };

        let merged_tags = merge_tag_sets(&base_tags, &local_extracted.tags, &remote_extracted.tags);
        let merged_bytes = match update_xmp_packet_tags(Some(template_bytes), &merged_tags) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => EMPTY_MERGED_XMP_PACKET.to_vec(),
            Err(_) => return BinaryAtomicHandler::keep_both().reconcile(input),
        };

        Ok(ReconcileResult::Merged {
            acknowledged_meta: AcknowledgedMeta::from_bytes(&merged_bytes),
            bytes: merged_bytes,
        })
    }
}

/// Selects the authoritative non-tag XMP template (`None` when both sides modified non-tag fields
/// divergently and require `keep_both` conflict preservation).
fn select_non_tag_template<'a>(
    baseline: Option<&'a [u8]>,
    local: &'a [u8],
    remote: &'a [u8],
) -> Option<&'a [u8]> {
    let Ok(local_remote_diff) = has_non_tag_xmp_difference(local, remote) else {
        return None;
    };
    if !local_remote_diff {
        // Both sides carry identical non-tag metadata; choose canonically so merges are commutative.
        let chosen = if local <= remote { local } else { remote };
        return Some(chosen);
    }

    let base = baseline?;
    let Ok(local_changed_non_tag) = has_non_tag_xmp_difference(base, local) else {
        return None;
    };
    let Ok(remote_changed_non_tag) = has_non_tag_xmp_difference(base, remote) else {
        return None;
    };

    match (local_changed_non_tag, remote_changed_non_tag) {
        (true, false) => Some(local),
        (false, true) => Some(remote),
        (false, false) => Some(if local <= remote { local } else { remote }),
        (true, true) => None,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use stratomicon_library::render_canonical_xmp_packet;

    use super::*;
    use crate::sync::handler::CleanupMode;

    fn make_xmp(tags: &[&str]) -> Vec<u8> {
        let owned: Vec<String> = tags.iter().map(|t| (*t).to_owned()).collect();
        render_canonical_xmp_packet(&owned)
            .expect("render")
            .expect("packet")
    }

    fn make_rated_xmp(rating: &str, tags: &[&str]) -> Vec<u8> {
        let base = format!(
            "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" xmp:Rating=\"{rating}\"/></rdf:RDF></x:xmpmeta>"
        );
        let owned: Vec<String> = tags.iter().map(|t| (*t).to_owned()).collect();
        update_xmp_packet_tags(Some(base.as_bytes()), &owned)
            .expect("update")
            .expect("packet")
    }

    #[test]
    fn merges_concurrent_tag_additions_and_removals_commutatively() {
        let base = make_xmp(&["Trips/2026", "Draft"]);
        let local = make_xmp(&["Trips/2026", "People/Ada"]);
        let remote = make_xmp(&["Trips/2026", "Draft", "Places/Rome"]);

        let handler = XmpTagMergeHandler::new();
        let resolutions = BTreeMap::new();
        let out_lr = handler
            .reconcile(ReconcileInput {
                baseline: Some(&base),
                deletion_resolutions: &resolutions,
                local: &local,
                mode: CleanupMode::PruneExpired,
                now_utc: 1_800_000_000,
                relative_path: "assets/photo.jpg.xmp",
                remote: &remote,
                retention_days: 30,
            })
            .expect("reconcile lr");
        let out_rl = handler
            .reconcile(ReconcileInput {
                baseline: Some(&base),
                deletion_resolutions: &resolutions,
                local: &remote,
                mode: CleanupMode::PruneExpired,
                now_utc: 1_800_000_000,
                relative_path: "assets/photo.jpg.xmp",
                remote: &local,
                retention_days: 30,
            })
            .expect("reconcile rl");

        let bytes_lr = match out_lr {
            ReconcileResult::Merged { bytes, .. } => Some(bytes),
            ReconcileResult::Conflict(_) => None,
        }
        .expect("merged lr");
        let bytes_rl = match out_rl {
            ReconcileResult::Merged { bytes, .. } => Some(bytes),
            ReconcileResult::Conflict(_) => None,
        }
        .expect("merged rl");

        assert_eq!(bytes_lr, bytes_rl);
        let tags = extract_tags_from_xmp_bytes(&bytes_lr)
            .expect("parse merged")
            .tags;
        assert_eq!(
            tags,
            vec![
                "People/Ada".to_owned(),
                "Places/Rome".to_owned(),
                "Trips/2026".to_owned(),
            ]
        );
    }

    #[test]
    fn preserves_single_sided_non_tag_change_and_keeps_both_on_divergent_non_tag_edits() {
        let base = make_rated_xmp("3", &["Nature"]);
        let local = make_rated_xmp("5", &["Nature", "Alps"]);
        let remote = make_rated_xmp("3", &["Nature", "Summer"]);

        let handler = XmpTagMergeHandler::new();
        let resolutions = BTreeMap::new();
        let merged = handler
            .reconcile(ReconcileInput {
                baseline: Some(&base),
                deletion_resolutions: &resolutions,
                local: &local,
                mode: CleanupMode::PruneExpired,
                now_utc: 1_800_000_000,
                relative_path: "photo.jpg.xmp",
                remote: &remote,
                retention_days: 30,
            })
            .expect("reconcile");
        let merged_bytes = match merged {
            ReconcileResult::Merged {
                acknowledged_meta,
                bytes,
            } => {
                assert!(acknowledged_meta.extra_local_write.is_none());
                Some(bytes)
            }
            ReconcileResult::Conflict(_) => None,
        }
        .expect("single-sided non-tag edit merges cleanly");
        assert!(std::str::from_utf8(&merged_bytes)
            .expect("utf8")
            .contains("xmp:Rating=\"5\""));

        // Divergent rating edits (5 vs 4) fall back safely to keep_both conflict copy.
        let remote_divergent = make_rated_xmp("4", &["Nature", "Summer"]);
        let divergent = handler
            .reconcile(ReconcileInput {
                baseline: Some(&base),
                deletion_resolutions: &resolutions,
                local: &local,
                mode: CleanupMode::PruneExpired,
                now_utc: 1_800_000_000,
                relative_path: "photo.jpg.xmp",
                remote: &remote_divergent,
                retention_days: 30,
            })
            .expect("divergent reconcile");
        let extra = match divergent {
            ReconcileResult::Merged {
                acknowledged_meta, ..
            } => acknowledged_meta.extra_local_write,
            ReconcileResult::Conflict(_) => None,
        };
        assert!(extra.is_some());
    }
}
