// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Declarative sync rules and programmatic hook contracts for plugins.
//!
//! # Architecture Contract for Future `crates/stratomicon-sync`
//!
//! A future `stratomicon-sync` crate (handling local file watching, in-memory reconciliation,
//! and `WebDAV` synchronization) consumes `stratomicon-plugin`'s [`crate::PluginRegistry`] through
//! two transport-agnostic entry points without coupling to Tauri, `axum`, or plugin internals:
//!
//! 1. **Rule lookup:** Call `PluginRegistry::sync_rules_for(relative_path)` before reading,
//!    reloading, or synchronizing a vault file. The returned [`ResolvedSyncRules`] provides the
//!    file's effective [`SyncStrategy`], [`ConflictResolutionPolicy`], [`ExternalChangePolicy`],
//!    and [`MemoryAuthority`].
//! 2. **Programmatic hook delegation:** When `on_conflict` or `watch_external_changes` resolves
//!    to `delegate_plugin` (or `memory_authority` resolves to `plugin_decide`), `stratomicon-sync`
//!    constructs a [`SyncHookContext`] carrying metadata and optional local/disk/remote states,
//!    then calls `PluginRegistry::invoke_sync_hook(plugin_id, &context)`.
//! 3. **Fallback behavior:** If the target plugin has no WASM module, lacks `sync:rules` or
//!    `wasm:execute` permissions, or is blocked by [`crate::PluginTrustPolicy`], `stratomicon-sync`
//!    receives a typed [`crate::PluginError`] and falls back deterministically to safe user
//!    prompting (`SyncDecision::DeferToUser`) or `KeepBoth`.

use serde::{Deserialize, Serialize};
use stratomicon_library::sha256_hex;

/// Policy governing how synchronization conflicts between local and remote revisions are resolved.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictResolutionPolicy {
    /// Delegate conflict resolution to the owning plugin's WASM `on_sync_conflict` hook.
    DelegatePlugin,
    /// Preserve both conflicting versions by writing a deterministic conflict copy.
    #[default]
    KeepBoth,
    /// Prefer the local revision over the remote revision.
    LocalWins,
    /// Prefer the remote revision over the local revision.
    RemoteWins,
}

impl ConflictResolutionPolicy {
    /// Returns the canonical lowercase directive value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DelegatePlugin => "delegate_plugin",
            Self::KeepBoth => "keep_both",
            Self::LocalWins => "local_wins",
            Self::RemoteWins => "remote_wins",
        }
    }

    /// Parses a manifest directive string into [`ConflictResolutionPolicy`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "delegate_plugin" => Some(Self::DelegatePlugin),
            "keep_both" => Some(Self::KeepBoth),
            "local_wins" => Some(Self::LocalWins),
            "remote_wins" => Some(Self::RemoteWins),
            _ => None,
        }
    }
}

/// Policy governing how external disk modifications detected while a file is open are handled.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalChangePolicy {
    /// Delegate external change handling to the owning plugin's WASM `on_external_change` hook.
    DelegatePlugin,
    /// Prompt the user before discarding or reloading active state.
    #[default]
    Prompt,
    /// Reload the updated file content from disk automatically.
    Reload,
}

impl ExternalChangePolicy {
    /// Returns the canonical lowercase directive value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DelegatePlugin => "delegate_plugin",
            Self::Prompt => "prompt",
            Self::Reload => "reload",
        }
    }

    /// Parses a manifest directive string into [`ExternalChangePolicy`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "delegate_plugin" => Some(Self::DelegatePlugin),
            "prompt" => Some(Self::Prompt),
            "reload" => Some(Self::Reload),
            _ => None,
        }
    }
}

/// Authority rule specifying how in-memory state is prioritized against on-disk modifications.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryAuthority {
    /// Treat the on-disk file state as authoritative when reconciling changes.
    #[default]
    DiskFirst,
    /// Treat the active in-memory buffer as authoritative until explicitly reloaded.
    MemoryFirst,
    /// Delegate reconciliation authority to the owning plugin's WASM hook.
    PluginDecide,
}

impl MemoryAuthority {
    /// Returns the canonical lowercase directive value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DiskFirst => "disk_first",
            Self::MemoryFirst => "memory_first",
            Self::PluginDecide => "plugin_decide",
        }
    }

    /// Parses a manifest directive string into [`MemoryAuthority`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "disk_first" => Some(Self::DiskFirst),
            "memory_first" => Some(Self::MemoryFirst),
            "plugin_decide" => Some(Self::PluginDecide),
            _ => None,
        }
    }
}

/// Byte-based 3-way reconciliation request routed to a plugin's `on_sync_conflict` hook.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PluginSyncReconcileRequest<'a> {
    /// Common ancestor baseline bytes `B`, when previously synchronized.
    pub baseline: Option<&'a [u8]>,
    /// Exact local file bytes `L`.
    pub local: &'a [u8],
    /// Explicit deterministic UTC instant in signed seconds since `1970-01-01T00:00:00Z`.
    pub now_utc_seconds: i64,
    /// Normalized vault-relative path of the file being reconciled.
    pub relative_path: &'a str,
    /// Exact remote file bytes `R`.
    pub remote: &'a [u8],
}

/// Effective sync rules resolved for a specific vault file path.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSyncRules {
    /// Owning plugin identifier when rules originated from a plugin manifest.
    pub plugin_id: Option<String>,
    /// Effective declarative sync rule set for the file.
    pub rules: SyncRuleSpec,
}

/// Action returned by a plugin WASM sync hook after inspecting [`SyncHookContext`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "decision", content = "payload")]
pub enum SyncDecision {
    /// Keep the local revision or in-memory state.
    AcceptLocal,
    /// Accept the remote or external disk revision.
    AcceptRemote,
    /// Ask the user to resolve the discrepancy manually.
    DeferToUser {
        /// Concise Sentence-case explanation shown to the user.
        reason: String,
    },
    /// Preserve both revisions without discarding either version.
    KeepBoth,
    /// Replace target file content with merged raw bytes produced by the plugin.
    MergedContent(Vec<u8>),
}

/// Snapshot metadata and optional raw bytes describing one revision of a vault file.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFileState {
    /// Optional raw file bytes for content-aware inspection or merge.
    pub content_bytes: Option<Vec<u8>>,
    /// Optional hex-encoded digest identifying the content revision.
    pub content_hash: Option<String>,
    /// Optional last-modified UNIX timestamp in milliseconds.
    pub modified_unix_ms: Option<u64>,
    /// Optional byte length of the revision.
    pub size_bytes: Option<u64>,
}

impl SyncFileState {
    /// Builds a content-hashed [`SyncFileState`] from exact raw bytes.
    #[must_use]
    pub fn from_bytes(bytes: &[u8]) -> Self {
        Self {
            content_bytes: Some(bytes.to_vec()),
            content_hash: Some(format!("sha256:{}", sha256_hex(bytes))),
            modified_unix_ms: None,
            size_bytes: Some(u64::try_from(bytes.len()).unwrap_or(u64::MAX)),
        }
    }
}

/// Serializable input passed to a plugin's programmatic sync or file-read hook.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncHookContext {
    /// Optional common ancestor baseline state `B` for 3-way plugin reconciliation.
    #[serde(default)]
    pub baseline_state: Option<SyncFileState>,
    /// Current on-disk file state when present.
    pub disk_state: Option<SyncFileState>,
    /// Lifecycle event triggering this hook call.
    pub hook: SyncHookKind,
    /// Current in-memory buffer state when present.
    pub local_memory_state: Option<SyncFileState>,
    /// Optional explicit deterministic UTC instant in signed seconds since `1970-01-01T00:00:00Z`.
    #[serde(default)]
    pub now_utc_seconds: Option<i64>,
    /// Normalized relative path of the vault file.
    pub relative_path: String,
    /// Optional remote synchronization state when syncing against a server.
    pub remote_state: Option<SyncFileState>,
}

impl SyncHookContext {
    /// Constructs a deterministic 3-way [`SyncHookKind::OnSyncConflict`] context from raw bytes.
    #[must_use]
    pub fn for_reconcile(request: PluginSyncReconcileRequest<'_>) -> Self {
        Self {
            baseline_state: request.baseline.map(SyncFileState::from_bytes),
            disk_state: Some(SyncFileState::from_bytes(request.local)),
            hook: SyncHookKind::OnSyncConflict,
            local_memory_state: None,
            now_utc_seconds: Some(request.now_utc_seconds),
            relative_path: request.relative_path.to_owned(),
            remote_state: Some(SyncFileState::from_bytes(request.remote)),
        }
    }
}

/// Lifecycle hook event kinds that a plugin WASM module can implement.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncHookKind {
    /// Triggered when an external process modifies a tracked vault file on disk.
    OnExternalChange,
    /// Triggered when a vault file is read from disk into the workspace.
    OnFileRead,
    /// Triggered when local and remote revisions diverge during synchronization.
    OnSyncConflict,
}

impl SyncHookKind {
    /// Returns the canonical lowercase hook name.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OnExternalChange => "on_external_change",
            Self::OnFileRead => "on_file_read",
            Self::OnSyncConflict => "on_sync_conflict",
        }
    }

    /// Parses a manifest hook string into [`SyncHookKind`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "on_external_change" => Some(Self::OnExternalChange),
            "on_file_read" => Some(Self::OnFileRead),
            "on_sync_conflict" => Some(Self::OnSyncConflict),
            _ => None,
        }
    }
}

/// Declarative synchronization and external-change rules declared in `plugin.nom`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRuleSpec {
    /// Authority precedence between in-memory buffers and disk revisions.
    pub memory_authority: MemoryAuthority,
    /// Conflict resolution strategy for sync divergence.
    pub on_conflict: ConflictResolutionPolicy,
    /// File-level synchronization strategy.
    pub strategy: SyncStrategy,
    /// Reaction to external filesystem edits while the file is open.
    pub watch_external_changes: ExternalChangePolicy,
}

impl SyncRuleSpec {
    /// Returns safe default sync rules for binary or unrecognized non-`.nom` vault files.
    #[must_use]
    pub const fn default_binary() -> Self {
        Self {
            memory_authority: MemoryAuthority::DiskFirst,
            on_conflict: ConflictResolutionPolicy::KeepBoth,
            strategy: SyncStrategy::BinaryAtomic,
            watch_external_changes: ExternalChangePolicy::Reload,
        }
    }

    /// Returns safe default sync rules for native `.nom` or plain-text vault files.
    #[must_use]
    pub const fn default_text() -> Self {
        Self {
            memory_authority: MemoryAuthority::MemoryFirst,
            on_conflict: ConflictResolutionPolicy::KeepBoth,
            strategy: SyncStrategy::TextLineMerge,
            watch_external_changes: ExternalChangePolicy::Prompt,
        }
    }
}

impl Default for SyncRuleSpec {
    fn default() -> Self {
        Self::default_binary()
    }
}

/// High-level synchronization strategy for a file type.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncStrategy {
    /// Synchronize the file atomically as an opaque binary payload.
    #[default]
    BinaryAtomic,
    /// Exclude matching files from remote synchronization.
    Ignore,
    /// Use plugin-defined structured reconciliation semantics.
    StructuredCustom,
    /// Synchronize the file using UTF-8 line-based merging.
    TextLineMerge,
}

impl SyncStrategy {
    /// Returns the canonical lowercase directive value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BinaryAtomic => "binary_atomic",
            Self::Ignore => "ignore",
            Self::StructuredCustom => "structured_custom",
            Self::TextLineMerge => "text_line_merge",
        }
    }

    /// Parses a manifest directive string into [`SyncStrategy`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "binary_atomic" => Some(Self::BinaryAtomic),
            "ignore" => Some(Self::Ignore),
            "structured_custom" => Some(Self::StructuredCustom),
            "text_line_merge" => Some(Self::TextLineMerge),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_enums_and_hook_contracts_round_trip_through_json_and_strings() {
        for strategy in [
            SyncStrategy::BinaryAtomic,
            SyncStrategy::Ignore,
            SyncStrategy::StructuredCustom,
            SyncStrategy::TextLineMerge,
        ] {
            assert_eq!(
                SyncStrategy::from_str_name(strategy.as_str()),
                Some(strategy)
            );
        }

        for policy in [
            ConflictResolutionPolicy::DelegatePlugin,
            ConflictResolutionPolicy::KeepBoth,
            ConflictResolutionPolicy::LocalWins,
            ConflictResolutionPolicy::RemoteWins,
        ] {
            assert_eq!(
                ConflictResolutionPolicy::from_str_name(policy.as_str()),
                Some(policy)
            );
        }

        for external in [
            ExternalChangePolicy::DelegatePlugin,
            ExternalChangePolicy::Prompt,
            ExternalChangePolicy::Reload,
        ] {
            assert_eq!(
                ExternalChangePolicy::from_str_name(external.as_str()),
                Some(external)
            );
        }

        for authority in [
            MemoryAuthority::DiskFirst,
            MemoryAuthority::MemoryFirst,
            MemoryAuthority::PluginDecide,
        ] {
            assert_eq!(
                MemoryAuthority::from_str_name(authority.as_str()),
                Some(authority)
            );
        }

        for hook in [
            SyncHookKind::OnExternalChange,
            SyncHookKind::OnFileRead,
            SyncHookKind::OnSyncConflict,
        ] {
            assert_eq!(SyncHookKind::from_str_name(hook.as_str()), Some(hook));
        }

        let context = SyncHookContext {
            baseline_state: Some(SyncFileState::from_bytes(b"base")),
            disk_state: Some(SyncFileState {
                content_bytes: Some(b"disk".to_vec()),
                content_hash: Some("sha256:disk".into()),
                modified_unix_ms: Some(1_700_000_000_000),
                size_bytes: Some(4),
            }),
            hook: SyncHookKind::OnSyncConflict,
            local_memory_state: None,
            now_utc_seconds: Some(1_700_000_002),
            relative_path: "tasks/board.json".into(),
            remote_state: Some(SyncFileState {
                content_bytes: Some(b"remote".to_vec()),
                content_hash: Some("sha256:remote".into()),
                modified_unix_ms: Some(1_700_000_001_000),
                size_bytes: Some(6),
            }),
        };
        let encoded_context =
            serde_json::to_string(&context).expect("SyncHookContext must serialize");
        let decoded_context: SyncHookContext =
            serde_json::from_str(&encoded_context).expect("SyncHookContext must deserialize");
        assert_eq!(decoded_context, context);

        let from_req = SyncHookContext::for_reconcile(PluginSyncReconcileRequest {
            baseline: Some(b"base"),
            local: b"local",
            now_utc_seconds: 1_700_000_002,
            relative_path: "plans/sprint.tdf",
            remote: b"remote",
        });
        assert_eq!(from_req.hook, SyncHookKind::OnSyncConflict);
        assert_eq!(from_req.now_utc_seconds, Some(1_700_000_002));
        assert_eq!(
            from_req
                .baseline_state
                .as_ref()
                .and_then(|state| state.content_bytes.as_deref()),
            Some(b"base".as_slice())
        );

        let decisions = [
            SyncDecision::AcceptLocal,
            SyncDecision::AcceptRemote,
            SyncDecision::KeepBoth,
            SyncDecision::MergedContent(b"merged".to_vec()),
            SyncDecision::DeferToUser {
                reason: "Conflicting edits require manual review.".into(),
            },
        ];
        for decision in decisions {
            let encoded = serde_json::to_string(&decision).expect("SyncDecision must serialize");
            let decoded: SyncDecision =
                serde_json::from_str(&encoded).expect("SyncDecision must deserialize");
            assert_eq!(decoded, decision);
        }
    }
}
