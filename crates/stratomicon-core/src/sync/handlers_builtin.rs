// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Built-in non-`.nom` [`SyncHandler`] implementations:
//! - [`BinaryAtomicHandler`]: Declarative conflict policy (`keep_both`, `local_wins`, `remote_wins`)
//!   with deterministic commutative conflict-copy naming for opaque binary vault files (such as `.pdf`).
//! - [`PluginSyncHandlerAdapter`]: Byte-based delegation bridge connecting registered plugin
//!   `on_sync_conflict` hooks (`stratomicon-plugin`) to [`crate::SyncEngine`].

use stratomicon_library::{
    extract_relative_file_name, extract_relative_parent_folder, sha256_hex,
    split_file_name_stem_extension, NomUtcTimestamp,
};
use stratomicon_plugin::{
    ConflictResolutionPolicy, PluginError, PluginSyncReconcileRequest, SyncDecision,
};

use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::{
    AcknowledgedMeta, ExtraLocalFileWrite, ReconcileInput, ReconcileResult, SyncHandler,
};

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
                let copy_path = build_conflict_copy_path(input.relative_path, &secondary_hex);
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

/// Constructs a deterministic conflict copy path `<parent>/<stem>.conflict-<hash8><ext>`.
#[must_use]
pub(crate) fn build_conflict_copy_path(relative_path: &str, sha256_hex_digest: &str) -> String {
    let short_hash = sha256_hex_digest.get(..8).unwrap_or(sha256_hex_digest);
    let parent = extract_relative_parent_folder(relative_path);
    let file_name = extract_relative_file_name(relative_path);
    let (stem, extension) = split_file_name_stem_extension(file_name);
    let copy_name = if extension.is_empty() {
        format!("{stem}.conflict-{short_hash}")
    } else {
        format!("{stem}.conflict-{short_hash}.{extension}")
    };
    if parent.is_empty() {
        copy_name
    } else {
        format!("{parent}/{copy_name}")
    }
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
}
