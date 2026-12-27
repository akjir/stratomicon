// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Built-in non-`.nom` [`SyncHandler`] implementations:
//! - [`BinaryAtomicHandler`]: Declarative conflict policy (`keep_both`, `local_wins`, `remote_wins`)
//!   with deterministic commutative conflict-copy naming for opaque binary vault files (such as `.pdf`).
//! - [`PluginSyncHandlerAdapter`]: Byte-based delegation bridge connecting registered plugin
//!   `on_sync_conflict` hooks (`stratomicon-plugin`) to [`crate::SyncEngine`].

use stratomicon_library::{sha256_hex, NomUtcTimestamp};
use stratomicon_plugin::{
    ConflictResolutionPolicy, PluginError, PluginSyncReconcileRequest, SyncDecision,
};

use crate::fs_util::segments_eq_case_insensitive;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::{
    AcknowledgedMeta, ExtraLocalFileWrite, ReconcileInput, ReconcileResult, SyncHandler,
};
use crate::sync::resolution::format_bounded_conflict_copy_path;

/// Stable handler identifier reported by [`BinaryAtomicHandler::id`].
pub const BINARY_ATOMIC_HANDLER_ID: &str = "binary-atomic";

/// Stable handler identifier prefix reported by [`PluginSyncHandlerAdapter::id`].
pub const PLUGIN_SYNC_HANDLER_PREFIX: &str = "plugin:";

/// Built-in [`SyncHandler`] for opaque binary and non-`.nom` vault files using a declarative
/// [`ConflictResolutionPolicy`] (`keep_both`, `local_wins`, `remote_wins`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BinaryAtomicHandler {
    policy: ConflictResolutionPolicy,
}

impl BinaryAtomicHandler {
    /// Creates a [`BinaryAtomicHandler`] governed by `policy`.
    #[must_use]
    pub const fn new(policy: ConflictResolutionPolicy) -> Self {
        Self { policy }
    }

    /// Creates a [`BinaryAtomicHandler`] using the safe default [`ConflictResolutionPolicy::KeepBoth`].
    #[must_use]
    pub const fn keep_both() -> Self {
        Self {
            policy: ConflictResolutionPolicy::KeepBoth,
        }
    }

    /// Returns the configured [`ConflictResolutionPolicy`].
    #[must_use]
    pub const fn policy(&self) -> ConflictResolutionPolicy {
        self.policy
    }
}

impl Default for BinaryAtomicHandler {
    fn default() -> Self {
        Self::keep_both()
    }
}

impl SyncHandler for BinaryAtomicHandler {
    fn id(&self) -> &str {
        BINARY_ATOMIC_HANDLER_ID
    }

    fn reconcile(&self, input: ReconcileInput<'_>) -> Result<ReconcileResult, SyncError> {
        let now_utc = NomUtcTimestamp::from_utc_seconds(input.now_utc).ok_or_else(|| {
            SyncError::InvalidParameter {
                detail: format!("now_utc seconds {} is outside NOM UTC range", input.now_utc),
            }
        })?;

        // Fast paths: identical payloads or single-sided change relative to baseline B.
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

        // Concurrent modification of an opaque binary payload.
        match self.policy {
            ConflictResolutionPolicy::LocalWins => Ok(ReconcileResult::Merged {
                acknowledged_meta: AcknowledgedMeta::from_bytes(input.local),
                bytes: input.local.to_vec(),
            }),
            ConflictResolutionPolicy::RemoteWins => Ok(ReconcileResult::Merged {
                acknowledged_meta: AcknowledgedMeta::from_bytes(input.remote),
                bytes: input.remote.to_vec(),
            }),
            ConflictResolutionPolicy::KeepBoth => {
                // Commutative tie-break: lexicographically greater SHA-256 stays at the primary
                // path while the other version is preserved verbatim at a deterministic conflict copy.
                let local_hex = sha256_hex(input.local);
                let remote_hex = sha256_hex(input.remote);
                let (primary_bytes, secondary_bytes, secondary_hex) = if local_hex >= remote_hex {
                    (input.local, input.remote, remote_hex)
                } else {
                    (input.remote, input.local, local_hex)
                };
                let Some(copy_path) = build_conflict_copy_path(input.relative_path, &secondary_hex)
                else {
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: input.baseline,
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: now_utc,
                        detail: "Binary conflict copy path exceeds maximum vault or remote path length; manual resolution required.",
                        entity_id: None,
                        handler_id: self.id(),
                        kind: ConflictKind::BinaryConflict,
                        local_bytes: Some(input.local),
                        local_path: None,
                        relative_path: input.relative_path,
                        remote_bytes: Some(input.remote),
                        remote_etag: None,
                        remote_path: None,
                    });
                    return Ok(ReconcileResult::Conflict(Box::new(report)));
                };
                let mut acknowledged_meta = AcknowledgedMeta::from_bytes(primary_bytes);
                acknowledged_meta.extra_local_write = Some(ExtraLocalFileWrite {
                    bytes: secondary_bytes.to_vec(),
                    relative_path: copy_path,
                });
                Ok(ReconcileResult::Merged {
                    acknowledged_meta,
                    bytes: primary_bytes.to_vec(),
                })
            }
            ConflictResolutionPolicy::DelegatePlugin => {
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: input.baseline,
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at: now_utc,
                    detail:
                        "Binary file requires plugin sync delegation or manual conflict resolution.",
                    entity_id: None,
                    handler_id: self.id(),
                    kind: ConflictKind::BinaryConflict,
                    local_bytes: Some(input.local),
                    local_path: None,
                    relative_path: input.relative_path,
                    remote_bytes: Some(input.remote),
                    remote_etag: None,
                    remote_path: None,
                });
                Ok(ReconcileResult::Conflict(Box::new(report)))
            }
        }
    }
}

/// Callback boundary invoking a plugin's byte-based `on_sync_conflict` hook (`stratomicon-plugin`).
pub trait PluginSyncInvoker: Send + Sync {
    /// Invokes `plugin_id`'s programmatic `on_sync_conflict` hook with `request`.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when the plugin is inactive, lacks `sync:rules`, WASM is disallowed,
    /// or sandboxed execution fails.
    fn reconcile_via_plugin(
        &self,
        plugin_id: &str,
        request: PluginSyncReconcileRequest<'_>,
    ) -> Result<SyncDecision, PluginError>;
}

/// Byte-based [`SyncHandler`] adapter delegating custom vault formats (such as `.tdf`) to an
/// active plugin's `on_sync_conflict` hook with deterministic safe fallback on denial or failure.
pub struct PluginSyncHandlerAdapter<I: PluginSyncInvoker> {
    handler_id: String,
    invoker: I,
    plugin_id: String,
}

impl<I: PluginSyncInvoker> PluginSyncHandlerAdapter<I> {
    /// Wraps `plugin_id` and `invoker` as a format-agnostic [`SyncHandler`].
    #[must_use]
    pub fn new(plugin_id: impl Into<String>, invoker: I) -> Self {
        let plugin_id = plugin_id.into();
        let handler_id = format!("{PLUGIN_SYNC_HANDLER_PREFIX}{plugin_id}");
        Self {
            handler_id,
            invoker,
            plugin_id,
        }
    }

    /// Returns the owning plugin identifier targeted by this adapter.
    #[must_use]
    pub fn plugin_id(&self) -> &str {
        self.plugin_id.as_str()
    }
}

impl<I: PluginSyncInvoker> SyncHandler for PluginSyncHandlerAdapter<I> {
    fn id(&self) -> &str {
        self.handler_id.as_str()
    }

    fn reconcile(&self, input: ReconcileInput<'_>) -> Result<ReconcileResult, SyncError> {
        reconcile_via_plugin_callback(&self.plugin_id, self.id(), input, |plugin_id, request| {
            self.invoker.reconcile_via_plugin(plugin_id, request)
        })
    }
}

/// Shared byte-based plugin delegation flow used by both [`PluginSyncHandlerAdapter`] and
/// [`crate::sync::engine::SyncEngine`].
pub(crate) fn reconcile_via_plugin_callback<F>(
    plugin_id: &str,
    handler_id: &str,
    input: ReconcileInput<'_>,
    invoke: F,
) -> Result<ReconcileResult, SyncError>
where
    F: FnOnce(&str, PluginSyncReconcileRequest<'_>) -> Result<SyncDecision, PluginError>,
{
    let now_utc = NomUtcTimestamp::from_utc_seconds(input.now_utc).ok_or_else(|| {
        SyncError::InvalidParameter {
            detail: format!("now_utc seconds {} is outside NOM UTC range", input.now_utc),
        }
    })?;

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

    let request = PluginSyncReconcileRequest {
        baseline: input.baseline,
        local: input.local,
        now_utc_seconds: input.now_utc,
        relative_path: input.relative_path,
        remote: input.remote,
    };
    let decision = match invoke(plugin_id, request) {
        Ok(decision) => decision,
        Err(plugin_error) => {
            let detail = format!(
                "Plugin '{plugin_id}' could not reconcile '{}': {}",
                input.relative_path,
                plugin_error.public_message()
            );
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: input.baseline,
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at: now_utc,
                detail: &detail,
                entity_id: None,
                handler_id,
                kind: ConflictKind::PluginConflict,
                local_bytes: Some(input.local),
                local_path: None,
                relative_path: input.relative_path,
                remote_bytes: Some(input.remote),
                remote_etag: None,
                remote_path: None,
            });
            return Ok(ReconcileResult::Conflict(Box::new(report)));
        }
    };

    translate_plugin_sync_decision(handler_id, &input, now_utc, decision)
}

/// Converts a plugin [`SyncDecision`] into a format-neutral [`ReconcileResult`].
pub(crate) fn translate_plugin_sync_decision(
    handler_id: &str,
    input: &ReconcileInput<'_>,
    now_utc: NomUtcTimestamp,
    decision: SyncDecision,
) -> Result<ReconcileResult, SyncError> {
    match decision {
        SyncDecision::AcceptLocal => Ok(ReconcileResult::Merged {
            acknowledged_meta: AcknowledgedMeta::from_bytes(input.local),
            bytes: input.local.to_vec(),
        }),
        SyncDecision::AcceptRemote => Ok(ReconcileResult::Merged {
            acknowledged_meta: AcknowledgedMeta::from_bytes(input.remote),
            bytes: input.remote.to_vec(),
        }),
        SyncDecision::MergedContent(bytes) => {
            let acknowledged_meta = AcknowledgedMeta::from_bytes(&bytes);
            Ok(ReconcileResult::Merged {
                acknowledged_meta,
                bytes,
            })
        }
        SyncDecision::KeepBoth => BinaryAtomicHandler::keep_both().reconcile(*input),
        SyncDecision::DeferToUser { reason } => {
            let detail = if reason.trim().is_empty() {
                "Plugin deferred synchronization conflict to manual user resolution."
            } else {
                reason.as_str()
            };
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: input.baseline,
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at: now_utc,
                detail,
                entity_id: None,
                handler_id,
                kind: ConflictKind::PluginConflict,
                local_bytes: Some(input.local),
                local_path: None,
                relative_path: input.relative_path,
                remote_bytes: Some(input.remote),
                remote_etag: None,
                remote_path: None,
            });
            Ok(ReconcileResult::Conflict(Box::new(report)))
        }
    }
}

/// Constructs a deterministic, bounded conflict copy path `<parent>/<stem>.conflict-<hash8>[.<ext>]`
/// guaranteed to differ from `relative_path`, falling back to `conflict-<hash8>-2` if the primary
/// suffix collapses onto `relative_path`, or `None` when neither distinct path fits within bounds.
#[must_use]
pub(crate) fn build_conflict_copy_path(
    relative_path: &str,
    sha256_hex_digest: &str,
) -> Option<String> {
    let short_hash = sha256_hex_digest.get(..8).unwrap_or(sha256_hex_digest);
    let primary_suffix = format!("conflict-{short_hash}");
    if let Some(candidate) = format_bounded_conflict_copy_path(relative_path, &primary_suffix) {
        if !segments_eq_case_insensitive(&candidate, relative_path) {
            return Some(candidate);
        }
    }
    let fallback_suffix = format!("conflict-{short_hash}-2");
    format_bounded_conflict_copy_path(relative_path, &fallback_suffix)
        .filter(|candidate| !segments_eq_case_insensitive(candidate, relative_path))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use crate::sync::handler::CleanupMode;

    use super::*;

    fn sample_now() -> i64 {
        NomUtcTimestamp::parse_strict("2026-06-01T12:00:00Z")
            .expect("valid utc")
            .to_utc_seconds()
    }

    #[test]
    fn binary_atomic_handler_handles_single_sided_and_commutative_keep_both() {
        let handler = BinaryAtomicHandler::keep_both();
        let empty = BTreeMap::new();
        let base = b"%PDF-1.5 base";
        let local = b"%PDF-1.5 local-edit";
        let remote = b"%PDF-1.5 remote-edit";

        // Single-sided remote edit adopts remote cleanly.
        let single_remote = handler
            .reconcile(ReconcileInput {
                baseline: Some(base),
                deletion_resolutions: &empty,
                local: base,
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: "docs/manual.pdf",
                remote,
                retention_days: 30,
            })
            .expect("single-sided remote");
        assert!(matches!(
            single_remote,
            ReconcileResult::Merged { ref bytes, ref acknowledged_meta }
                if bytes == remote && acknowledged_meta.extra_local_write.is_none()
        ));

        // Concurrent edits produce commutative primary + conflict copy.
        let lr = handler
            .reconcile(ReconcileInput {
                baseline: Some(base),
                deletion_resolutions: &empty,
                local,
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: "docs/manual.pdf",
                remote,
                retention_days: 30,
            })
            .expect("keep_both L,R");
        let rl = handler
            .reconcile(ReconcileInput {
                baseline: Some(base),
                deletion_resolutions: &empty,
                local: remote,
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: "docs/manual.pdf",
                remote: local,
                retention_days: 30,
            })
            .expect("keep_both R,L");
        assert_eq!(lr, rl, "BinaryAtomicHandler keep_both must be commutative");
        match lr {
            ReconcileResult::Merged {
                acknowledged_meta,
                bytes,
            } => {
                let extra = acknowledged_meta
                    .extra_local_write
                    .expect("conflict copy must be produced");
                assert!(extra.relative_path.starts_with("docs/manual.conflict-"));
                assert!(
                    !extra.relative_path.contains(".."),
                    "conflict copy must not contain double dots: `{}`",
                    extra.relative_path
                );
                assert!(std::path::Path::new(&extra.relative_path)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf")));
                assert_ne!(bytes, extra.bytes);
                assert!(
                    (bytes == local && extra.bytes == remote)
                        || (bytes == remote && extra.bytes == local)
                );
            }
            ReconcileResult::Conflict(report) => {
                assert!(
                    matches!(
                        ReconcileResult::Conflict(report),
                        ReconcileResult::Merged { .. }
                    ),
                    "expected Merged keep_both"
                );
            }
        }
    }

    struct FailingInvoker;
    impl PluginSyncInvoker for FailingInvoker {
        fn reconcile_via_plugin(
            &self,
            _plugin_id: &str,
            _request: PluginSyncReconcileRequest<'_>,
        ) -> Result<SyncDecision, PluginError> {
            Err(PluginError::WasmApprovalRequired)
        }
    }

    #[test]
    fn plugin_sync_handler_adapter_falls_back_safely_on_policy_error() {
        let adapter = PluginSyncHandlerAdapter::new("tdf-sync", FailingInvoker);
        let empty = BTreeMap::new();
        let outcome = adapter
            .reconcile(ReconcileInput {
                baseline: Some(b"base"),
                deletion_resolutions: &empty,
                local: b"local",
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: "boards/plan.tdf",
                remote: b"remote",
                retention_days: 30,
            })
            .expect("policy error produces safe conflict report");
        assert!(matches!(
            outcome,
            ReconcileResult::Conflict(report)
                if report.kind == ConflictKind::PluginConflict
                    && report.handler_id == "plugin:tdf-sync"
        ));
    }

    #[test]
    fn binary_atomic_keep_both_must_not_emit_double_dot_extension() {
        let handler = BinaryAtomicHandler::keep_both();
        let empty = BTreeMap::new();
        let result = handler
            .reconcile(ReconcileInput {
                baseline: Some(b"base"),
                deletion_resolutions: &empty,
                local: b"local-bytes",
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: "docs/manual.pdf",
                remote: b"remote-bytes",
                retention_days: 30,
            })
            .expect("reconcile");
        let copy_path = match result {
            ReconcileResult::Merged {
                acknowledged_meta, ..
            } => {
                acknowledged_meta
                    .extra_local_write
                    .expect("conflict copy must be emitted")
                    .relative_path
            }
            other @ ReconcileResult::Conflict(_) => {
                assert!(
                    matches!(other, ReconcileResult::Merged { .. }),
                    "expected Merged outcome for keep_both, got {other:?}"
                );
                String::new()
            }
        };
        assert!(
            !copy_path.contains(".."),
            "unexpected double dot in `{copy_path}`"
        );
        let file_name = stratomicon_library::extract_relative_file_name(&copy_path);
        let (stem, extension) = stratomicon_library::split_file_name_stem_extension(file_name);
        assert_eq!(extension, ".pdf");
        assert!(
            stratomicon_library::is_valid_relative_path_segment(stem),
            "conflict copy stem `{stem}` must remain a valid path segment"
        );
        assert!(
            crate::sync::remote::validate_remote_path(&copy_path).is_ok(),
            "conflict copy path `{copy_path}` must pass remote path validation"
        );
    }

    #[test]
    fn binary_atomic_keep_both_bounds_long_paths_and_escalates_unfit_parent() {
        let handler = BinaryAtomicHandler::keep_both();
        let empty = BTreeMap::new();

        // 91 * 11 + 14 = 1015 bytes (valid: <= MAX_REMOTE_PATH_BYTES = 1024, segments <= 200).
        let deep_parent = vec!["abcdefghij"; 91].join("/");
        let long_valid_path = format!("{deep_parent}/manual1234.pdf");
        assert!(crate::sync::remote::validate_remote_path(&long_valid_path).is_ok());

        let deep_result = handler
            .reconcile(ReconcileInput {
                baseline: Some(b"base"),
                deletion_resolutions: &empty,
                local: b"local-v2",
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: &long_valid_path,
                remote: b"remote-v2",
                retention_days: 30,
            })
            .expect("reconcile deep path");
        if let ReconcileResult::Merged {
            acknowledged_meta, ..
        } = deep_result
        {
            if let Some(extra) = acknowledged_meta.extra_local_write {
                assert!(
                    crate::sync::remote::validate_remote_path(&extra.relative_path).is_ok(),
                    "conflict copy path must remain valid: len={}",
                    extra.relative_path.len()
                );
                assert!(
                    crate::runtime::RelativeVaultPath::parse(&extra.relative_path).is_ok(),
                    "conflict copy path must pass RelativeVaultPath::parse"
                );
            }
        }

        // Valid 245-byte filename at root must stay within NAME_MAX (<= 255 bytes).
        let long_root_file = format!("{}.pdf", "a".repeat(241));
        assert_eq!(long_root_file.len(), 245);
        let root_result = handler
            .reconcile(ReconcileInput {
                baseline: Some(b"base"),
                deletion_resolutions: &empty,
                local: b"local-root",
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: &long_root_file,
                remote: b"remote-root",
                retention_days: 30,
            })
            .expect("reconcile long root filename");
        let root_copy = match root_result {
            ReconcileResult::Merged {
                acknowledged_meta, ..
            } => {
                acknowledged_meta
                    .extra_local_write
                    .expect("conflict copy for long root filename")
                    .relative_path
            }
            other @ ReconcileResult::Conflict(_) => {
                assert!(
                    matches!(other, ReconcileResult::Merged { .. }),
                    "expected Merged for long root filename, got {other:?}"
                );
                String::new()
            }
        };
        assert!(
            stratomicon_library::extract_relative_file_name(&root_copy).len() <= 255,
            "conflict copy filename exceeded NAME_MAX: len={}",
            root_copy.len()
        );
        assert!(crate::sync::remote::validate_remote_path(&root_copy).is_ok());

        // Parent leaving fewer than 23 bytes for `<stem>.conflict-<hash8>.pdf` must escalate to BinaryConflict.
        let overly_deep_parent = format!("{}/abcd", vec!["abcdefghij"; 91].join("/"));
        let unfit_path = format!("{overly_deep_parent}/a.pdf");
        assert!(crate::sync::remote::validate_remote_path(&unfit_path).is_ok());
        let unfit_result = handler
            .reconcile(ReconcileInput {
                baseline: Some(b"base"),
                deletion_resolutions: &empty,
                local: b"local-unfit",
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: &unfit_path,
                remote: b"remote-unfit",
                retention_days: 30,
            })
            .expect("reconcile unfit parent");
        assert!(
            matches!(
                unfit_result,
                ReconcileResult::Conflict(report) if report.kind == ConflictKind::BinaryConflict
            ),
            "parent leaving insufficient room for conflict copy must escalate to BinaryConflict"
        );
    }

    #[test]
    fn binary_atomic_keep_both_must_never_return_conflict_copy_equal_to_primary_path() {
        let handler = BinaryAtomicHandler::keep_both();
        let empty = BTreeMap::new();
        let candidate_a = b"%PDF-1.5 version-a";
        let candidate_b = b"%PDF-1.5 version-b";
        let (local, remote) = if sha256_hex(candidate_a) < sha256_hex(candidate_b) {
            (candidate_a.as_slice(), candidate_b.as_slice())
        } else {
            (candidate_b.as_slice(), candidate_a.as_slice())
        };
        let secondary_hex = sha256_hex(local);
        let short_hash = &secondary_hex[..8];

        // Valid 200-byte root filename at MAX_CONFLICT_COPY_SEGMENT_BYTES.
        let root_path = format!("{}.conflict-{short_hash}.pdf", "a".repeat(178));
        assert_eq!(root_path.len(), 200);
        assert!(crate::sync::remote::validate_remote_path(&root_path).is_ok());

        let root_result = handler
            .reconcile(ReconcileInput {
                baseline: None,
                deletion_resolutions: &empty,
                local,
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: &root_path,
                remote,
                retention_days: 30,
            })
            .expect("reconcile root conflict-shaped filename");
        if let ReconcileResult::Merged {
            acknowledged_meta, ..
        } = root_result
        {
            let extra = acknowledged_meta
                .extra_local_write
                .expect("KeepBoth must produce conflict copy or escalate to Conflict");
            assert_ne!(
                extra.relative_path, root_path,
                "conflict copy path must differ from primary path"
            );
            assert!(crate::sync::remote::validate_remote_path(&extra.relative_path).is_ok());
            assert!(crate::runtime::RelativeVaultPath::parse(&extra.relative_path).is_ok());
        }

        // Valid 1024-byte nested path where suffixed retry `-2` does not fit.
        let deep_parent = format!("{}/0123456789", vec!["abcdefghij"; 90].join("/"));
        let deep_path = format!("{deep_parent}/a.conflict-{short_hash}.pdf");
        assert_eq!(deep_path.len(), 1024);
        assert!(crate::sync::remote::validate_remote_path(&deep_path).is_ok());

        let deep_result = handler
            .reconcile(ReconcileInput {
                baseline: None,
                deletion_resolutions: &empty,
                local,
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: &deep_path,
                remote,
                retention_days: 30,
            })
            .expect("reconcile deep 1024-byte conflict-shaped path");
        assert!(
            matches!(
                deep_result,
                ReconcileResult::Conflict(report) if report.kind == ConflictKind::BinaryConflict
            ),
            "1024-byte conflict-shaped path with no room for distinct copy must escalate to BinaryConflict"
        );
    }

    #[test]
    fn conflict_copy_paths_reject_case_insensitive_alias_of_primary_path() {
        use crate::fs_util::segments_eq_case_insensitive;
        use crate::sync::resolution::build_unique_conflict_copy_path;

        let candidate_a = b"%PDF-1.5 version-a";
        let candidate_b = b"%PDF-1.5 version-b";
        let (local, remote) = if sha256_hex(candidate_a) < sha256_hex(candidate_b) {
            (candidate_a.as_slice(), candidate_b.as_slice())
        } else {
            (candidate_b.as_slice(), candidate_a.as_slice())
        };
        let secondary_hex = sha256_hex(local);
        let short_hash = &secondary_hex[..8];

        // 1. 200-byte root filename differing only in ASCII case (CONFLICT vs conflict).
        let upper_root_path = format!("{}.CONFLICT-{short_hash}.pdf", "a".repeat(178));
        assert_eq!(upper_root_path.len(), 200);
        assert!(
            format_bounded_conflict_copy_path(&upper_root_path, &format!("conflict-{short_hash}"))
                .is_none(),
            "format_bounded_conflict_copy_path must reject case-insensitive alias of base_relative_path"
        );
        let unique_copy = build_unique_conflict_copy_path(&upper_root_path, local, |_| false)
            .expect("attempt -2 must succeed when attempt 1 aliases primary case-insensitively");
        assert!(
            !segments_eq_case_insensitive(&unique_copy, &upper_root_path),
            "unique conflict copy `{unique_copy}` must not case-insensitively alias `{upper_root_path}`"
        );
        let built_copy = build_conflict_copy_path(&upper_root_path, &secondary_hex)
            .expect("build_conflict_copy_path must fall back to -2 on case-insensitive alias");
        assert!(
            !segments_eq_case_insensitive(&built_copy, &upper_root_path),
            "built conflict copy `{built_copy}` must not case-insensitively alias `{upper_root_path}`"
        );

        // 2. 1024-byte nested path with uppercase CONFLICT leaving no room for -2 must escalate.
        let handler = BinaryAtomicHandler::keep_both();
        let empty = BTreeMap::new();
        let deep_parent = format!("{}/0123456789", vec!["abcdefghij"; 90].join("/"));
        let upper_deep_path = format!("{deep_parent}/a.CONFLICT-{short_hash}.pdf");
        assert_eq!(upper_deep_path.len(), 1024);
        let deep_result = handler
            .reconcile(ReconcileInput {
                baseline: None,
                deletion_resolutions: &empty,
                local,
                mode: CleanupMode::PruneExpired,
                now_utc: sample_now(),
                relative_path: &upper_deep_path,
                remote,
                retention_days: 30,
            })
            .expect("reconcile deep uppercase conflict-shaped path");
        assert!(
            matches!(
                deep_result,
                ReconcileResult::Conflict(report) if report.kind == ConflictKind::BinaryConflict
            ),
            "1024-byte path whose only bounded copy case-insensitively aliases primary must escalate to BinaryConflict"
        );
    }
}
