// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for synchronization status ([`SyncStatusDto`]), cycle summaries
//! ([`SyncCycleSummaryDto`]), deletion resolutions ([`DeletionResolutionDto`]), and unresolved
//! conflict reports ([`SyncConflictReportDto`]).

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::net::Ipv6Addr;

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    is_valid_conflict_id, ConfigureWebDavSyncRequest, ConflictKind, CoreError,
    CredentialStorageBackend, CredentialStorageStatus, DeletionResolution,
    ResolveSyncConflictRequest, Revision, SyncBlockMergeChoice, SyncConflictBlockDiff,
    SyncConflictBlockStatus, SyncConflictDetail, SyncConflictReport, SyncConflictResolutionResult,
    SyncConflictResolutionStrategy, SyncConflictSideSnapshot, SyncCycleSummary, SyncStatusSnapshot,
    TestWebDavConnectionRequest, WebDavConnectionTestResult, WebDavSyncConfigSnapshot,
    WebDavSyncMode, DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS, MAX_CONFLICT_BLOCK_RESOLUTIONS,
    MAX_VAULT_BINARY_BYTES,
};

/// Maximum UTF-8 byte length of one `<block_id>` key in [`ResolveSyncConflictRequestDto::block_resolutions`].
const MAX_CONFLICT_BLOCK_ID_BYTES: usize = 64;

/// Wire classification of an unresolved synchronization conflict (`snake_case`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKindDto {
    /// Concurrent modification of an opaque binary or non-`.nom` vault file.
    BinaryConflict,
    /// Concurrent modification of the same surviving Top-Level Block under strict escalation.
    BlockContentConflict,
    /// Remote payload failed UTF-8, `NOM Base 1.0.0`, or format integrity validation.
    CorruptRemoteFile,
    /// Live Top-Level Block(s) collided with active opposing `deleted` tombstones (`NOM-SYNC-011`).
    DeletionConflict,
    /// Two distinct files on local and remote claim the same `<entity_id>` without a baseline move.
    DuplicateEntityId,
    /// Local and remote files at the same path disagree on `<entity_id>` or `<entity_directive>`.
    EntityMismatch,
    /// Expired or pruned tombstone collided with an offline surviving Top-Level Block.
    ExpiredTombstone,
    /// One side deleted a tracked file while the opposing side modified it since baseline.
    FileEditDeleteConflict,
    /// Same `<entity_id>` was moved or renamed to two distinct paths concurrently.
    PathConflict,
    /// Owning plugin sync hook deferred conflict resolution to the user or failed safely.
    PluginConflict,
    /// Remote store regressed below the device's previously synced state (backup restore detected).
    SyncGenerationRollback,
}

impl From<ConflictKind> for ConflictKindDto {
    fn from(kind: ConflictKind) -> Self {
        match kind {
            ConflictKind::BinaryConflict => Self::BinaryConflict,
            ConflictKind::BlockContentConflict => Self::BlockContentConflict,
            ConflictKind::CorruptRemoteFile => Self::CorruptRemoteFile,
            ConflictKind::DeletionConflict => Self::DeletionConflict,
            ConflictKind::DuplicateEntityId => Self::DuplicateEntityId,
            ConflictKind::EntityMismatch => Self::EntityMismatch,
            ConflictKind::ExpiredTombstone => Self::ExpiredTombstone,
            ConflictKind::FileEditDeleteConflict => Self::FileEditDeleteConflict,
            ConflictKind::PathConflict => Self::PathConflict,
            ConflictKind::PluginConflict => Self::PluginConflict,
            ConflictKind::SyncGenerationRollback => Self::SyncGenerationRollback,
        }
    }
}

impl From<ConflictKindDto> for ConflictKind {
    fn from(kind: ConflictKindDto) -> Self {
        match kind {
            ConflictKindDto::BinaryConflict => Self::BinaryConflict,
            ConflictKindDto::BlockContentConflict => Self::BlockContentConflict,
            ConflictKindDto::CorruptRemoteFile => Self::CorruptRemoteFile,
            ConflictKindDto::DeletionConflict => Self::DeletionConflict,
            ConflictKindDto::DuplicateEntityId => Self::DuplicateEntityId,
            ConflictKindDto::EntityMismatch => Self::EntityMismatch,
            ConflictKindDto::ExpiredTombstone => Self::ExpiredTombstone,
            ConflictKindDto::FileEditDeleteConflict => Self::FileEditDeleteConflict,
            ConflictKindDto::PathConflict => Self::PathConflict,
            ConflictKindDto::PluginConflict => Self::PluginConflict,
            ConflictKindDto::SyncGenerationRollback => Self::SyncGenerationRollback,
        }
    }
}

/// Wire representation of an explicit `NOM-SYNC-011` `DeletionConflict` resolution choice.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeletionResolutionDto {
    /// Confirm block deletion with monotonic tombstone advancement.
    Delete,
    /// Retain the live Top-Level Block with monotonic revision advancement.
    Keep,
}

impl From<DeletionResolution> for DeletionResolutionDto {
    fn from(resolution: DeletionResolution) -> Self {
        match resolution {
            DeletionResolution::Delete => Self::Delete,
            DeletionResolution::Keep => Self::Keep,
        }
    }
}

impl From<DeletionResolutionDto> for DeletionResolution {
    fn from(resolution: DeletionResolutionDto) -> Self {
        match resolution {
            DeletionResolutionDto::Delete => Self::Delete,
            DeletionResolutionDto::Keep => Self::Keep,
        }
    }
}

/// Serializable camelCase conflict report handoff contract for UI conflict resolution workflows.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictReportDto {
    /// Optional bounded UTF-8 preview excerpt of common ancestor baseline `B`.
    pub base_excerpt: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of baseline `B`.
    pub base_revision: Option<String>,
    /// Sorted ascending ASCII list of affected Top-Level `<block_id>`s when applicable.
    pub block_ids: Vec<String>,
    /// Optional conflict copy relative path created by `keep_both` strategies.
    pub conflict_copy_path: Option<String>,
    /// Deterministic conflict identifier (`sc-<16-lowercase-hex>`).
    pub conflict_id: String,
    /// UTC timestamp when the conflict was detected (`YYYY-MM-DDTHH:MM:SSZ`).
    pub detected_at: String,
    /// Sanitized Sentence-case explanation safe to display in UI and logs.
    pub detail: String,
    /// Optional stable 10-character Base62 `<entity_id>` of the affected `.nom` entity.
    pub entity_id: Option<String>,
    /// Identifier of the `SyncHandler` or engine subsystem that reported this conflict.
    pub handler_id: String,
    /// Machine-readable `snake_case` classification of this conflict.
    pub kind: ConflictKindDto,
    /// Optional bounded UTF-8 preview excerpt of local revision `L`.
    pub local_excerpt: Option<String>,
    /// Optional local vault-relative path (set when differing from `remote_path`).
    pub local_path: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of local `L`.
    pub local_revision: Option<String>,
    /// Primary normalized vault-relative path affected by this conflict.
    pub relative_path: String,
    /// Optional strong `ETag` observed on the remote object.
    pub remote_etag: Option<String>,
    /// Optional bounded UTF-8 preview excerpt of remote revision `R`.
    pub remote_excerpt: Option<String>,
    /// Optional remote vault-relative path (set when differing from `local_path`).
    pub remote_path: Option<String>,
    /// Optional canonical `sha256:<64-lowercase-hex>` revision of remote `R`.
    pub remote_revision: Option<String>,
}

impl From<SyncConflictReport> for SyncConflictReportDto {
    fn from(report: SyncConflictReport) -> Self {
        Self {
            base_excerpt: report.base_excerpt,
            base_revision: report.base_revision,
            block_ids: report.block_ids,
            conflict_copy_path: report.conflict_copy_path,
            conflict_id: report.conflict_id,
            detected_at: report.detected_at.to_string(),
            detail: report.detail,
            entity_id: report.entity_id,
            handler_id: report.handler_id,
            kind: ConflictKindDto::from(report.kind),
            local_excerpt: report.local_excerpt,
            local_path: report.local_path,
            local_revision: report.local_revision,
            relative_path: report.relative_path,
            remote_etag: report.remote_etag,
            remote_excerpt: report.remote_excerpt,
            remote_path: report.remote_path,
            remote_revision: report.remote_revision,
        }
    }
}

/// Serializable camelCase summary of one completed synchronization engine cycle.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncCycleSummaryDto {
    /// Unresolved conflicts detected or remaining active during this cycle.
    pub conflicts: Vec<SyncConflictReportDto>,
    /// Paths deferred without overwriting because local disk changed concurrently (OCC).
    pub deferred_local_occ: Vec<String>,
    /// Paths deleted locally to match unconflicted remote deletions.
    pub deleted_local: Vec<String>,
    /// Paths deleted on remote via CAS to match unconflicted local deletions.
    pub deleted_remote: Vec<String>,
    /// Paths reconciled cleanly via `SyncHandler`.
    pub merged: Vec<String>,
    /// Destination paths moved locally from single-sided remote entity moves.
    pub moved_local: Vec<String>,
    /// Destination paths moved remotely from single-sided local entity moves.
    pub moved_remote: Vec<String>,
    /// Paths pulled cleanly from remote into local disk and `SQLite`.
    pub pulled: Vec<String>,
    /// Paths pushed cleanly to remote via CAS `If-None-Match` or `If-Match`.
    pub pushed: Vec<String>,
    /// Paths already synchronized with zero local or remote mutations.
    pub unchanged: Vec<String>,
}

impl From<SyncCycleSummary> for SyncCycleSummaryDto {
    fn from(summary: SyncCycleSummary) -> Self {
        Self {
            conflicts: summary
                .conflicts
                .into_iter()
                .map(SyncConflictReportDto::from)
                .collect(),
            deferred_local_occ: summary.deferred_local_occ,
            deleted_local: summary.deleted_local,
            deleted_remote: summary.deleted_remote,
            merged: summary.merged,
            moved_local: summary.moved_local,
            moved_remote: summary.moved_remote,
            pulled: summary.pulled,
            pushed: summary.pushed,
            unchanged: summary.unchanged,
        }
    }
}

/// Wire representation of the configured `WebDAV` synchronization trigger mode (`snake_case`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WebDavSyncModeDto {
    /// Periodic automatic synchronization at the configured interval.
    Interval,
    /// Explicit user-triggered synchronization only.
    #[default]
    Manual,
}

impl From<WebDavSyncMode> for WebDavSyncModeDto {
    fn from(mode: WebDavSyncMode) -> Self {
        match mode {
            WebDavSyncMode::Interval => Self::Interval,
            WebDavSyncMode::Manual => Self::Manual,
        }
    }
}

impl From<WebDavSyncModeDto> for WebDavSyncMode {
    fn from(mode: WebDavSyncModeDto) -> Self {
        match mode {
            WebDavSyncModeDto::Interval => Self::Interval,
            WebDavSyncModeDto::Manual => Self::Manual,
        }
    }
}

/// Wire discriminator describing which backend stores or supplies `WebDAV` credentials.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialStorageBackendDto {
    /// Credentials are supplied by process environment variables (`STRATOMICON_WEBDAV_*`).
    Environment,
    /// Credentials are persisted in the native OS keyring outside the vault.
    OsKeyring,
    /// Credentials are kept strictly in RAM for the current session only.
    #[default]
    SessionMemory,
}

impl From<CredentialStorageBackend> for CredentialStorageBackendDto {
    fn from(backend: CredentialStorageBackend) -> Self {
        match backend {
            CredentialStorageBackend::Environment => Self::Environment,
            CredentialStorageBackend::OsKeyring => Self::OsKeyring,
            CredentialStorageBackend::SessionMemory => Self::SessionMemory,
        }
    }
}

impl From<CredentialStorageBackendDto> for CredentialStorageBackend {
    fn from(backend: CredentialStorageBackendDto) -> Self {
        match backend {
            CredentialStorageBackendDto::Environment => Self::Environment,
            CredentialStorageBackendDto::OsKeyring => Self::OsKeyring,
            CredentialStorageBackendDto::SessionMemory => Self::SessionMemory,
        }
    }
}

/// Non-secret wire DTO describing the active credential storage backend and fallback status.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStorageStatusDto {
    /// Active backend holding credentials (`os_keyring`, `environment`, or `session_memory`).
    pub backend: CredentialStorageBackendDto,
    /// True when the OS keyring failed or is locked and degraded to zero-disk RAM fallback.
    pub fallback_active: bool,
    /// Optional sanitized Sentence-case explanation when `fallback_active` is `true`.
    pub fallback_reason: Option<String>,
    /// True when stored credentials persist across restarts (`os_keyring` or `environment`).
    pub persistent: bool,
}

impl From<CredentialStorageStatus> for CredentialStorageStatusDto {
    fn from(status: CredentialStorageStatus) -> Self {
        Self {
            backend: CredentialStorageBackendDto::from(status.backend),
            fallback_active: status.fallback_active,
            fallback_reason: status.fallback_reason,
            persistent: status.persistent,
        }
    }
}

/// Serializable camelCase snapshot of a vault's local synchronization and `WebDAV` runtime state.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatusDto {
    /// Number of files currently tracked in `.stratomicon/sync/baseline.json`.
    pub baseline_entry_count: usize,
    /// True when a non-empty `WebDAV` endpoint URL is configured for the active vault.
    pub configured: bool,
    /// Non-secret credential storage backend and emergency fallback status.
    #[serde(default)]
    pub credential_storage: CredentialStorageStatusDto,
    /// True when `WebDAV` synchronization is enabled for the active vault.
    pub enabled: bool,
    /// True when credentials are available in the runtime credential provider or environment.
    pub has_credentials: bool,
    /// Sanitized diagnostic message from the most recent failed sync cycle, if any.
    pub last_error: Option<String>,
    /// Highest observed monotonic remote sync generation watermark.
    pub last_sync_generation: u64,
    /// UTC timestamp of the most recently completed sync cycle (`YYYY-MM-DDTHH:MM:SSZ`), if any.
    pub last_synced_at: Option<String>,
    /// True while a synchronization cycle is actively running for the open vault.
    pub sync_in_progress: bool,
    /// Configured periodic synchronization interval in seconds (`30..=86400`).
    pub sync_interval_seconds: u64,
    /// Configured synchronization trigger mode (`manual` or `interval`).
    pub sync_mode: WebDavSyncModeDto,
    /// Number of unresolved conflicts currently persisted in `.stratomicon/sync/conflicts.json`.
    pub unresolved_conflict_count: usize,
}

impl From<SyncStatusSnapshot> for SyncStatusDto {
    fn from(status: SyncStatusSnapshot) -> Self {
        Self {
            baseline_entry_count: status.baseline_entry_count,
            configured: status.configured,
            credential_storage: CredentialStorageStatusDto::from(status.credential_storage),
            enabled: status.enabled,
            has_credentials: status.has_credentials,
            last_error: status.last_error,
            last_sync_generation: status.last_sync_generation,
            last_synced_at: status.last_synced_at.map(|ts| ts.to_string()),
            sync_in_progress: status.sync_in_progress,
            sync_interval_seconds: status.sync_interval_seconds,
            sync_mode: WebDavSyncModeDto::from(status.sync_mode),
            unresolved_conflict_count: status.unresolved_conflict_count,
        }
    }
}

/// Serializable camelCase sanitized `WebDAV` sync configuration DTO (never exposes secrets).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSyncConfigDto {
    /// Explicit opt-in allowing unencrypted `http://` only for loopback or private LAN hosts.
    pub allow_insecure_local_http: bool,
    /// Normalized relative vault base collection path inside the `WebDAV` endpoint.
    pub base_path: String,
    /// True when a non-empty `WebDAV` endpoint URL is configured.
    pub configured: bool,
    /// Non-secret credential storage backend and emergency fallback status.
    #[serde(default)]
    pub credential_storage: CredentialStorageStatusDto,
    /// True when `WebDAV` synchronization is enabled for the active vault.
    pub enabled: bool,
    /// True when credentials are available in the active credential provider or environment.
    pub has_credentials: bool,
    /// Configured periodic synchronization interval in seconds (`30..=86400`).
    pub sync_interval_seconds: u64,
    /// Configured synchronization trigger mode (`manual` or `interval`).
    pub sync_mode: WebDavSyncModeDto,
    /// Sanitized `WebDAV` endpoint URL (empty when unconfigured).
    pub url: String,
    /// Non-secret `WebDAV` username (empty when unset).
    pub username: String,
}

impl From<WebDavSyncConfigSnapshot> for WebDavSyncConfigDto {
    fn from(snapshot: WebDavSyncConfigSnapshot) -> Self {
        Self {
            allow_insecure_local_http: snapshot.allow_insecure_local_http,
            base_path: snapshot.base_path,
            configured: snapshot.configured,
            credential_storage: CredentialStorageStatusDto::from(snapshot.credential_storage),
            enabled: snapshot.enabled,
            has_credentials: snapshot.has_credentials,
            sync_interval_seconds: snapshot.sync_interval_seconds,
            sync_mode: WebDavSyncModeDto::from(snapshot.sync_mode),
            url: snapshot.url,
            username: snapshot.username,
        }
    }
}

/// Default sync interval helper for serde deserialization.
const fn default_sync_interval_seconds() -> u64 {
    DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS
}

/// Serializable camelCase request payload for `configure_webdav_sync` (redacts secrets in `Debug`).
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureWebDavSyncRequestDto {
    /// Explicit opt-in allowing unencrypted `http://` only for loopback or private LAN hosts.
    #[serde(default)]
    pub allow_insecure_local_http: bool,
    /// Relative collection path inside the endpoint dedicated to this vault (empty = root).
    #[serde(default)]
    pub base_path: String,
    /// Optional HTTP Bearer token stored strictly in the runtime credential provider.
    #[serde(default)]
    pub bearer_token: Option<String>,
    /// When `true`, removes any stored password or bearer token for the active vault.
    #[serde(default)]
    pub clear_credentials: bool,
    /// Whether `WebDAV` synchronization is enabled for the active vault.
    #[serde(default)]
    pub enabled: bool,
    /// Optional HTTP Basic password stored strictly in the runtime credential provider.
    #[serde(default)]
    pub password: Option<String>,
    /// Periodic synchronization interval in seconds (`30..=86400`).
    #[serde(default = "default_sync_interval_seconds")]
    pub sync_interval_seconds: u64,
    /// Synchronization trigger mode (`manual` or `interval`).
    #[serde(default)]
    pub sync_mode: WebDavSyncModeDto,
    /// `WebDAV` endpoint URL (`https://...`, or loopback/LAN `http://...` with explicit opt-in).
    #[serde(default)]
    pub url: String,
    /// Optional non-secret username stored in `vault_local` `config.nom`.
    #[serde(default)]
    pub username: String,
}

impl Debug for ConfigureWebDavSyncRequestDto {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("ConfigureWebDavSyncRequestDto")
            .field("allow_insecure_local_http", &self.allow_insecure_local_http)
            .field("base_path", &self.base_path)
            .field(
                "bearer_token",
                &self.bearer_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("clear_credentials", &self.clear_credentials)
            .field("enabled", &self.enabled)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("sync_interval_seconds", &self.sync_interval_seconds)
            .field("sync_mode", &self.sync_mode)
            .field("url", &redact_url_for_debug(&self.url))
            .field("username", &self.username)
            .finish()
    }
}

impl From<ConfigureWebDavSyncRequestDto> for ConfigureWebDavSyncRequest {
    fn from(dto: ConfigureWebDavSyncRequestDto) -> Self {
        Self {
            allow_insecure_local_http: dto.allow_insecure_local_http,
            base_path: dto.base_path,
            bearer_token: dto.bearer_token,
            clear_credentials: dto.clear_credentials,
            enabled: dto.enabled,
            password: dto.password,
            sync_interval_seconds: dto.sync_interval_seconds,
            sync_mode: WebDavSyncMode::from(dto.sync_mode),
            url: dto.url,
            username: dto.username,
        }
    }
}

/// Serializable camelCase request payload for `test_webdav_connection` (redacts secrets in `Debug`).
#[derive(Clone, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestWebDavConnectionRequestDto {
    /// Optional override for local/LAN `http://` opt-in.
    #[serde(default)]
    pub allow_insecure_local_http: Option<bool>,
    /// Optional override for vault base collection path.
    #[serde(default)]
    pub base_path: Option<String>,
    /// Optional transient HTTP Bearer token for this test probe only.
    #[serde(default)]
    pub bearer_token: Option<String>,
    /// Optional transient HTTP Basic password for this test probe only.
    #[serde(default)]
    pub password: Option<String>,
    /// Optional override for the `WebDAV` endpoint URL.
    #[serde(default)]
    pub url: Option<String>,
    /// Optional override for the `WebDAV` username.
    #[serde(default)]
    pub username: Option<String>,
}

impl Debug for TestWebDavConnectionRequestDto {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("TestWebDavConnectionRequestDto")
            .field("allow_insecure_local_http", &self.allow_insecure_local_http)
            .field("base_path", &self.base_path)
            .field(
                "bearer_token",
                &self.bearer_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("url", &self.url.as_deref().map(redact_url_for_debug))
            .field("username", &self.username)
            .finish()
    }
}

impl From<TestWebDavConnectionRequestDto> for TestWebDavConnectionRequest {
    fn from(dto: TestWebDavConnectionRequestDto) -> Self {
        Self {
            allow_insecure_local_http: dto.allow_insecure_local_http,
            base_path: dto.base_path,
            bearer_token: dto.bearer_token,
            password: dto.password,
            url: dto.url,
            username: dto.username,
        }
    }
}

/// Serializable camelCase diagnostic outcome returned by `test_webdav_connection`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConnectionTestResultDto {
    /// True when the configured `base_path` collection currently exists on the server.
    pub base_collection_exists: bool,
    /// Normalized vault base collection path tested.
    pub base_path: String,
    /// Optional server `DAV` capability header (sanitized single line).
    pub dav_header: Option<String>,
    /// Sanitized endpoint URL (never contains userinfo or secrets).
    pub endpoint_url: String,
    /// Machine-readable error code when `ok` is `false`.
    pub error_code: Option<String>,
    /// HTTP status code observed from the server when a response was received.
    pub http_status: Option<u16>,
    /// Round-trip duration in milliseconds.
    pub latency_ms: u64,
    /// Sanitized Sentence-case human-readable summary.
    pub message: String,
    /// True when the `WebDAV` server responded cleanly with valid authentication and TLS.
    pub ok: bool,
}

impl From<WebDavConnectionTestResult> for WebDavConnectionTestResultDto {
    fn from(result: WebDavConnectionTestResult) -> Self {
        Self {
            base_collection_exists: result.base_collection_exists,
            base_path: result.base_path,
            dav_header: result.dav_header,
            endpoint_url: result.endpoint_url,
            error_code: result.error_code,
            http_status: result.http_status,
            latency_ms: result.latency_ms,
            message: result.message,
            ok: result.ok,
        }
    }
}

/// Wire classification of a user-selected conflict resolution strategy (`snake_case`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncConflictResolutionStrategyDto {
    /// Persist validated manual merge text or per-block merge selections.
    ApplyManualMerge,
    /// Preserve local state and write a deterministic conflict copy for remote.
    KeepBoth,
    /// Confirm local state as authoritative.
    KeepLocal,
    /// Adopt remote state locally (or confirm remote deletion).
    KeepRemote,
}

impl From<SyncConflictResolutionStrategy> for SyncConflictResolutionStrategyDto {
    fn from(strategy: SyncConflictResolutionStrategy) -> Self {
        match strategy {
            SyncConflictResolutionStrategy::ApplyManualMerge => Self::ApplyManualMerge,
            SyncConflictResolutionStrategy::KeepBoth => Self::KeepBoth,
            SyncConflictResolutionStrategy::KeepLocal => Self::KeepLocal,
            SyncConflictResolutionStrategy::KeepRemote => Self::KeepRemote,
        }
    }
}

impl From<SyncConflictResolutionStrategyDto> for SyncConflictResolutionStrategy {
    fn from(strategy: SyncConflictResolutionStrategyDto) -> Self {
        match strategy {
            SyncConflictResolutionStrategyDto::ApplyManualMerge => Self::ApplyManualMerge,
            SyncConflictResolutionStrategyDto::KeepBoth => Self::KeepBoth,
            SyncConflictResolutionStrategyDto::KeepLocal => Self::KeepLocal,
            SyncConflictResolutionStrategyDto::KeepRemote => Self::KeepRemote,
        }
    }
}

/// Wire per-block merge selection for `.nom` manual conflict resolution (`snake_case`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncBlockMergeChoiceDto {
    /// Delete the block and record a monotonic tombstone.
    Delete,
    /// Retain the local block version.
    Local,
    /// Adopt the remote block version.
    Remote,
}

impl From<SyncBlockMergeChoice> for SyncBlockMergeChoiceDto {
    fn from(choice: SyncBlockMergeChoice) -> Self {
        match choice {
            SyncBlockMergeChoice::Delete => Self::Delete,
            SyncBlockMergeChoice::Local => Self::Local,
            SyncBlockMergeChoice::Remote => Self::Remote,
        }
    }
}

impl From<SyncBlockMergeChoiceDto> for SyncBlockMergeChoice {
    fn from(choice: SyncBlockMergeChoiceDto) -> Self {
        match choice {
            SyncBlockMergeChoiceDto::Delete => Self::Delete,
            SyncBlockMergeChoiceDto::Local => Self::Local,
            SyncBlockMergeChoiceDto::Remote => Self::Remote,
        }
    }
}

/// Wire status classification for one differing `.nom` Top-Level Block (`snake_case`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncConflictBlockStatusDto {
    /// Both devices created a block with the same ID and divergent content.
    AddedBoth,
    /// Block was deleted locally while edited or preserved remotely.
    DeletedLocallyEditedRemotely,
    /// Block was edited or preserved locally while deleted remotely.
    EditedLocallyDeletedRemotely,
    /// Both devices modified the same surviving block concurrently.
    ModifiedBoth,
    /// Block exists only on the local side.
    OnlyLocal,
    /// Block exists only on the remote side.
    OnlyRemote,
}

impl From<SyncConflictBlockStatus> for SyncConflictBlockStatusDto {
    fn from(status: SyncConflictBlockStatus) -> Self {
        match status {
            SyncConflictBlockStatus::AddedBoth => Self::AddedBoth,
            SyncConflictBlockStatus::DeletedLocallyEditedRemotely => {
                Self::DeletedLocallyEditedRemotely
            }
            SyncConflictBlockStatus::EditedLocallyDeletedRemotely => {
                Self::EditedLocallyDeletedRemotely
            }
            SyncConflictBlockStatus::ModifiedBoth => Self::ModifiedBoth,
            SyncConflictBlockStatus::OnlyLocal => Self::OnlyLocal,
            SyncConflictBlockStatus::OnlyRemote => Self::OnlyRemote,
        }
    }
}

/// Serializable camelCase inspectable snapshot for one conflict side (`base`, `local`, or `remote`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictSideSnapshotDto {
    /// Exact byte length of the full payload when known.
    pub byte_size: Option<u64>,
    /// True when this side has a file/version present.
    pub exists: bool,
    /// True when payload bytes are non-UTF-8 binary data.
    pub is_binary: bool,
    /// Effective vault-relative path for this side.
    pub path: Option<String>,
    /// Canonical `sha256:<64-lowercase-hex>` revision digest when known.
    pub revision: Option<String>,
    /// Bounded UTF-8 preview or full text content.
    pub text: Option<String>,
    /// True when `text` is truncated relative to full payload bytes.
    pub truncated: bool,
}

impl From<SyncConflictSideSnapshot> for SyncConflictSideSnapshotDto {
    fn from(side: SyncConflictSideSnapshot) -> Self {
        Self {
            byte_size: side.byte_size,
            exists: side.exists,
            is_binary: side.is_binary,
            path: side.path,
            revision: side.revision,
            text: side.text,
            truncated: side.truncated,
        }
    }
}

/// Serializable camelCase per-block diff record for `.nom` sync conflicts.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictBlockDiffDto {
    /// Canonical serialized block in baseline `B`, when present.
    pub base_text: Option<String>,
    /// Stable Top-Level `<block_id>`.
    pub block_id: String,
    /// Block directive name when available.
    pub directive: Option<String>,
    /// Local deletion tombstone UTC timestamp when deleted locally.
    pub local_deleted_at: Option<String>,
    /// Local block `modified` UTC timestamp when present locally.
    pub local_modified: Option<String>,
    /// Canonical serialized block in local version `L`.
    pub local_text: Option<String>,
    /// Remote deletion tombstone UTC timestamp when deleted remotely.
    pub remote_deleted_at: Option<String>,
    /// Remote block `modified` UTC timestamp when present remotely.
    pub remote_modified: Option<String>,
    /// Canonical serialized block in remote version `R`.
    pub remote_text: Option<String>,
    /// Classification of this block's divergence.
    pub status: SyncConflictBlockStatusDto,
}

impl From<SyncConflictBlockDiff> for SyncConflictBlockDiffDto {
    fn from(diff: SyncConflictBlockDiff) -> Self {
        Self {
            base_text: diff.base_text,
            block_id: diff.block_id,
            directive: diff.directive,
            local_deleted_at: diff.local_deleted_at,
            local_modified: diff.local_modified,
            local_text: diff.local_text,
            remote_deleted_at: diff.remote_deleted_at,
            remote_modified: diff.remote_modified,
            remote_text: diff.remote_text,
            status: SyncConflictBlockStatusDto::from(diff.status),
        }
    }
}

/// Serializable camelCase detailed conflict inspection payload returned by `get_sync_conflict`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictDetailDto {
    /// Resolution strategies permitted for this conflict.
    pub allowed_strategies: Vec<SyncConflictResolutionStrategyDto>,
    /// Common ancestor baseline `B` snapshot.
    pub base: SyncConflictSideSnapshotDto,
    /// Per-block diff records for `.nom` conflicts.
    pub block_diffs: Vec<SyncConflictBlockDiffDto>,
    /// True when the local path currently exists on disk.
    pub current_local_exists: bool,
    /// Live on-disk canonical `sha256` revision to pass as `expectedRevision`.
    pub current_local_revision: Option<String>,
    /// True when the conflicted file is binary (non-UTF-8).
    pub is_binary: bool,
    /// True when the conflicted file is a `.nom` document.
    pub is_nom: bool,
    /// Local version `L` snapshot.
    pub local: SyncConflictSideSnapshotDto,
    /// True when the local file changed on disk since conflict detection.
    pub local_changed_since_detection: bool,
    /// Remote version `R` snapshot.
    pub remote: SyncConflictSideSnapshotDto,
    /// Underlying persisted [`SyncConflictReportDto`].
    pub report: SyncConflictReportDto,
}

impl From<SyncConflictDetail> for SyncConflictDetailDto {
    fn from(detail: SyncConflictDetail) -> Self {
        Self {
            allowed_strategies: detail
                .allowed_strategies
                .into_iter()
                .map(SyncConflictResolutionStrategyDto::from)
                .collect(),
            base: SyncConflictSideSnapshotDto::from(detail.base),
            block_diffs: detail
                .block_diffs
                .into_iter()
                .map(SyncConflictBlockDiffDto::from)
                .collect(),
            current_local_exists: detail.current_local_exists,
            current_local_revision: detail.current_local_revision,
            is_binary: detail.is_binary,
            is_nom: detail.is_nom,
            local: SyncConflictSideSnapshotDto::from(detail.local),
            local_changed_since_detection: detail.local_changed_since_detection,
            remote: SyncConflictSideSnapshotDto::from(detail.remote),
            report: SyncConflictReportDto::from(detail.report),
        }
    }
}

/// Serializable camelCase request payload for `resolve_sync_conflict`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveSyncConflictRequestDto {
    /// Optional per-block merge selections for `.nom` `apply_manual_merge`.
    #[serde(default)]
    pub block_resolutions: Option<BTreeMap<String, SyncBlockMergeChoiceDto>>,
    /// Exact persisted conflict identifier (`sc-<16-lowercase-hex>`).
    pub conflict_id: String,
    /// Live local revision guard checked via OCC (`Some` when file exists on disk, `None` when absent).
    #[serde(default)]
    pub expected_revision: Option<String>,
    /// Optional full UTF-8 manual merge payload for `apply_manual_merge`.
    #[serde(default)]
    pub merged_content: Option<String>,
    /// Selected deterministic resolution strategy.
    pub strategy: SyncConflictResolutionStrategyDto,
}

impl ResolveSyncConflictRequestDto {
    /// Validates request bounds and syntax off-lock before converting into a core
    /// [`ResolveSyncConflictRequest`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::SyncConflictInvalidInput`] when `conflict_id`, `expected_revision`,
    /// `block_resolutions`, or `merged_content` violate size or format bounds.
    pub fn try_into_core(self) -> Result<ResolveSyncConflictRequest, CoreError> {
        if !is_valid_conflict_id(&self.conflict_id) {
            return Err(CoreError::SyncConflictInvalidInput);
        }
        if let Some(ref revision) = self.expected_revision {
            if Revision::parse(revision).is_err() {
                return Err(CoreError::SyncConflictInvalidInput);
            }
        }
        if let Some(ref resolutions) = self.block_resolutions {
            if resolutions.len() > MAX_CONFLICT_BLOCK_RESOLUTIONS {
                return Err(CoreError::SyncConflictInvalidInput);
            }
            for block_id in resolutions.keys() {
                if block_id.is_empty() || block_id.len() > MAX_CONFLICT_BLOCK_ID_BYTES {
                    return Err(CoreError::SyncConflictInvalidInput);
                }
            }
        }
        if let Some(ref merged) = self.merged_content {
            if merged.len() > MAX_VAULT_BINARY_BYTES || merged.as_bytes().contains(&0) {
                return Err(CoreError::SyncConflictInvalidInput);
            }
        }
        Ok(ResolveSyncConflictRequest::from(self))
    }
}

impl From<ResolveSyncConflictRequestDto> for ResolveSyncConflictRequest {
    fn from(dto: ResolveSyncConflictRequestDto) -> Self {
        Self {
            block_resolutions: dto.block_resolutions.map(|entries| {
                entries
                    .into_iter()
                    .map(|(block_id, choice)| (block_id, SyncBlockMergeChoice::from(choice)))
                    .collect()
            }),
            conflict_id: dto.conflict_id,
            expected_revision: dto.expected_revision,
            merged_content: dto.merged_content,
            strategy: SyncConflictResolutionStrategy::from(dto.strategy),
        }
    }
}

/// Serializable camelCase committed outcome returned by `resolve_sync_conflict`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveSyncConflictResultDto {
    /// Relative path of any conflict copy created by `keep_both`.
    pub conflict_copy_path: Option<String>,
    /// Resolved conflict identifier removed from `.stratomicon/sync/conflicts.json`.
    pub conflict_id: String,
    /// Stable 10-character Base62 `<entity_id>` when a `.nom` entity was updated or preserved.
    pub entity_id: Option<String>,
    /// Post-commit `SQLite` index health status (`current`, `dirty`, `rebuilding`, `degraded`).
    pub index_status: String,
    /// Effective normalized local vault-relative path after resolution.
    pub relative_path: String,
    /// Number of unresolved conflicts remaining in `.stratomicon/sync/conflicts.json`.
    pub remaining_conflict_count: usize,
    /// Resulting canonical `sha256` revision on disk (`None` if local deletion was confirmed).
    pub revision: Option<String>,
    /// Strategy executed to resolve the conflict.
    pub strategy: SyncConflictResolutionStrategyDto,
}

impl From<SyncConflictResolutionResult> for ResolveSyncConflictResultDto {
    fn from(result: SyncConflictResolutionResult) -> Self {
        Self {
            conflict_copy_path: result.conflict_copy_path,
            conflict_id: result.conflict_id,
            entity_id: result.entity_id,
            index_status: result.index_status.as_str().to_owned(),
            relative_path: result.relative_path,
            remaining_conflict_count: result.remaining_conflict_count,
            revision: result.revision,
            strategy: SyncConflictResolutionStrategyDto::from(result.strategy),
        }
    }
}

/// Appends `[REDACTED]@<after_at>` or fail-closed `[REDACTED]` when the post-`@` host is invalid.
///
/// Returns `true` when the post-`@` host segment is safe to preserve alongside any trailing path,
/// or `false` when redaction failed closed.
fn append_redacted_at_suffix(redacted: &mut String, after_at: &str) -> bool {
    let host_segment = after_at.split('/').next().unwrap_or(after_at);
    if is_safe_host_segment(host_segment) {
        redacted.push_str("[REDACTED]@");
        redacted.push_str(after_at);
        true
    } else {
        redacted.push_str("[REDACTED]");
        false
    }
}

/// Returns `true` when a URL authority contains an invalid bracketed `IPv6` literal or a `:` that
/// is not a valid numeric port suffix.
fn authority_has_non_port_colon(authority: &str) -> bool {
    if authority.starts_with('[') {
        let Some(close_bracket) = authority.find(']') else {
            return true;
        };
        let host_body = &authority[1..close_bracket];
        if host_body.parse::<Ipv6Addr>().is_err() {
            return true;
        }
        let suffix = &authority[close_bracket + 1..];
        if suffix.is_empty() {
            return false;
        }
        return !suffix.strip_prefix(':').is_some_and(is_valid_port_number);
    }
    let Some((host, after_colon)) = authority.split_once(':') else {
        return false;
    };
    host.is_empty() || has_invalid_host_bytes(host) || !is_valid_port_number(after_colon)
}

/// Returns `true` when a non-bracketed host contains control, whitespace, bracket, or backslash
/// bytes.
fn has_invalid_host_bytes(host: &str) -> bool {
    host.bytes().any(|byte| {
        byte.is_ascii_control() || byte.is_ascii_whitespace() || matches!(byte, b'[' | b']' | b'\\')
    })
}

/// Returns `true` when a post-`@` host segment is a non-empty host or valid `IPv6` authority.
fn is_safe_host_segment(host_segment: &str) -> bool {
    if host_segment.is_empty() || authority_has_non_port_colon(host_segment) {
        return false;
    }
    if host_segment.starts_with('[') {
        return true;
    }
    !has_invalid_host_bytes(host_segment)
}

/// Returns `true` when `port` is a valid decimal TCP port (`0..=65535`) without sign or padding.
fn is_valid_port_number(port: &str) -> bool {
    !port.is_empty()
        && port.len() <= 5
        && !(port.len() > 1 && port.starts_with('0'))
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok()
}

/// Returns `true` when `scheme` matches RFC 3986 Section 3.1
/// (`ALPHA *(ALPHA / DIGIT / "+" / "-" / ".")`).
fn is_valid_url_scheme(scheme: &str) -> bool {
    let mut bytes = scheme.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'))
}

/// Fail-closed redaction for inputs without a valid RFC 3986 `scheme://` prefix.
fn redact_schemeless_url<'a>(raw: &'a str, trimmed: &str) -> Cow<'a, str> {
    let (leading_segment, remainder) = match trimmed.split_once('/') {
        Some((leading, rest)) => (leading, Some(rest)),
        None => (trimmed, None),
    };
    let remainder_has_colon = remainder.is_some_and(|rest| rest.contains(':'));
    if trimmed.contains(['@', '?', '#'])
        || authority_has_non_port_colon(leading_segment)
        || remainder_has_colon
    {
        return Cow::Borrowed("[REDACTED]");
    }
    Cow::Borrowed(raw)
}

/// Fail-closed redaction when `@` appears after the first `/`, `?`, or `#` delimiter.
fn redact_tail_with_at(
    scheme_prefix: &str,
    tail: &str,
    query_or_fragment: Option<usize>,
    capacity: usize,
) -> String {
    let mut redacted = String::with_capacity(capacity);
    redacted.push_str(scheme_prefix);
    if let Some(delimiter_index) = query_or_fragment {
        if tail[delimiter_index..].contains('@') {
            redacted.push_str("[REDACTED]");
        } else if let Some(at_in_path) = tail[..delimiter_index].rfind('@') {
            let _ =
                append_redacted_at_suffix(&mut redacted, &tail[at_in_path + 1..delimiter_index]);
        } else {
            redacted.push_str("[REDACTED]");
        }
        if let Some(delimiter) = tail.as_bytes().get(delimiter_index).copied() {
            redacted.push(char::from(delimiter));
        }
        redacted.push_str("[REDACTED]");
        return redacted;
    }

    if let Some(at_in_tail) = tail.rfind('@') {
        let _ = append_redacted_at_suffix(&mut redacted, &tail[at_in_tail + 1..]);
    } else {
        redacted.push_str("[REDACTED]");
    }
    redacted
}

/// Redacts embedded URL authority userinfo, query strings, and fragments before `Debug` output.
fn redact_url_for_debug(raw: &str) -> Cow<'_, str> {
    let trimmed = raw.trim();
    let Some(scheme_separator) = trimmed
        .find("://")
        .filter(|&separator| is_valid_url_scheme(&trimmed[..separator]))
    else {
        return redact_schemeless_url(raw, trimmed);
    };
    let authority_start = scheme_separator + 3;
    let after_scheme = &trimmed[authority_start..];
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    let tail = &after_scheme[authority_end..];
    let query_or_fragment = tail.find(['?', '#']);

    if tail.contains('@') {
        return Cow::Owned(redact_tail_with_at(
            &trimmed[..authority_start],
            tail,
            query_or_fragment,
            trimmed.len(),
        ));
    }

    let userinfo_at = authority.rfind('@');
    let ambiguous_userinfo = userinfo_at.is_none() && authority_has_non_port_colon(authority);
    if userinfo_at.is_none() && !ambiguous_userinfo && query_or_fragment.is_none() {
        return Cow::Borrowed(raw);
    }

    let mut redacted = String::with_capacity(trimmed.len());
    redacted.push_str(&trimmed[..authority_start]);
    let host_preserved = if let Some(at_index) = userinfo_at {
        append_redacted_at_suffix(&mut redacted, &authority[at_index + 1..])
    } else if ambiguous_userinfo {
        redacted.push_str("[REDACTED]");
        false
    } else {
        redacted.push_str(authority);
        true
    };
    if let Some(delimiter_index) = query_or_fragment {
        if host_preserved {
            redacted.push_str(&tail[..delimiter_index]);
        }
        if let Some(delimiter) = tail.as_bytes().get(delimiter_index).copied() {
            redacted.push(char::from(delimiter));
        }
        redacted.push_str("[REDACTED]");
    } else if host_preserved {
        redacted.push_str(tail);
    }
    Cow::Owned(redacted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webdav_request_dtos_redact_url_userinfo_query_and_fragment_secrets_in_debug() {
        let configure = ConfigureWebDavSyncRequestDto {
            allow_insecure_local_http: false,
            base_path: String::new(),
            bearer_token: Some("bearer-secret".to_owned()),
            clear_credentials: false,
            enabled: true,
            password: Some("basic-secret".to_owned()),
            sync_interval_seconds: 300,
            sync_mode: WebDavSyncModeDto::Manual,
            url: "https://alice:hunter2@dav.example.com/vault?token=tok_secret123#frag_secret"
                .to_owned(),
            username: "alice".to_owned(),
        };
        let configure_debug = format!("{configure:?}");
        assert!(!configure_debug.contains("basic-secret"));
        assert!(!configure_debug.contains("bearer-secret"));
        assert!(
            !configure_debug.contains("hunter2"),
            "URL password leaked: {configure_debug}"
        );
        assert!(
            !configure_debug.contains("tok_secret123"),
            "URL query secret leaked: {configure_debug}"
        );
        assert!(
            !configure_debug.contains("frag_secret"),
            "URL fragment secret leaked: {configure_debug}"
        );
        assert!(configure_debug.contains("https://[REDACTED]@dav.example.com/vault?[REDACTED]"));

        let probe = TestWebDavConnectionRequestDto {
            url: Some(
                "https://bob:topsecret99@dav.example.com/vault?api_key=key_secret456".to_owned(),
            ),
            ..TestWebDavConnectionRequestDto::default()
        };
        let probe_debug = format!("{probe:?}");
        assert!(
            !probe_debug.contains("topsecret99"),
            "URL password leaked: {probe_debug}"
        );
        assert!(
            !probe_debug.contains("key_secret456"),
            "URL query secret leaked: {probe_debug}"
        );

        let token_only = TestWebDavConnectionRequestDto {
            url: Some("https://api_secret_token@dav.example.com/vault#secret_frag".to_owned()),
            ..TestWebDavConnectionRequestDto::default()
        };
        let token_debug = format!("{token_only:?}");
        assert!(
            !token_debug.contains("api_secret_token"),
            "URL token userinfo leaked: {token_debug}"
        );
        assert!(
            !token_debug.contains("secret_frag"),
            "URL fragment secret leaked: {token_debug}"
        );

        let schemeless = TestWebDavConnectionRequestDto {
            url: Some("alice:rawsecret@dav.example.com/vault".to_owned()),
            ..TestWebDavConnectionRequestDto::default()
        };
        let schemeless_debug = format!("{schemeless:?}");
        assert!(
            !schemeless_debug.contains("rawsecret"),
            "schemeless URL userinfo leaked: {schemeless_debug}"
        );

        let clean = ConfigureWebDavSyncRequestDto {
            allow_insecure_local_http: false,
            base_path: "vault".to_owned(),
            bearer_token: None,
            clear_credentials: false,
            enabled: true,
            password: None,
            sync_interval_seconds: 300,
            sync_mode: WebDavSyncModeDto::Manual,
            url: "https://dav.example.com:8443/remote.php/dav".to_owned(),
            username: "alice".to_owned(),
        };
        let clean_debug = format!("{clean:?}");
        assert!(clean_debug.contains("https://dav.example.com:8443/remote.php/dav"));

        let ipv6 = TestWebDavConnectionRequestDto {
            url: Some("https://[::1]:8443/dav".to_owned()),
            ..TestWebDavConnectionRequestDto::default()
        };
        assert!(format!("{ipv6:?}").contains("https://[::1]:8443/dav"));

        let tricky_password = TestWebDavConnectionRequestDto {
            url: Some("https://alice:pw_part1?pw_part2@dav.example.com/vault".to_owned()),
            ..TestWebDavConnectionRequestDto::default()
        };
        let tricky_debug = format!("{tricky_password:?}");
        assert!(
            !tricky_debug.contains("pw_part1") && !tricky_debug.contains("pw_part2"),
            "password containing `?` leaked: {tricky_debug}"
        );
        assert!(tricky_debug.contains("https://[REDACTED]?[REDACTED]"));
    }

    #[test]
    fn redact_url_for_debug_blocks_slash_at_token_and_schemeless_credential_leaks() {
        let cases = [
            (
                "https://alice:pw_part1/pw_part2@dav.example.com/vault",
                "pw_part2",
            ),
            (
                "https://alice:pw_part1/pw_part2?pw_part3@dav.example.com/vault",
                "pw_part2",
            ),
            (
                "https://alice:p@ss_secret?pw2@dav.example.com/vault",
                "ss_secret",
            ),
            (
                "https://alice:p@ss_secret/pw2@dav.example.com/vault",
                "ss_secret",
            ),
            (
                "https://tok_part1/tok_part2@dav.example.com/vault",
                "tok_part1",
            ),
            (
                "https://tok_part1?tok_part2@dav.example.com/vault",
                "tok_part1",
            ),
            (
                "https://tok_part1#tok_part2@dav.example.com/vault",
                "tok_part1",
            ),
            (
                "https://alice:pw_part1/pw_part2@dav.example.com/vault?token=query_secret",
                "query_secret",
            ),
            (
                "https://alice:pw_part1/pw_part2@host:secret/vault",
                "secret",
            ),
            ("https://alice:p@ss:secret/vault", "secret"),
            ("alice:hunter2/vault", "hunter2"),
            ("alice:hunter2", "hunter2"),
        ];
        for (url, leaked_secret) in cases {
            let probe = TestWebDavConnectionRequestDto {
                url: Some(url.to_owned()),
                ..TestWebDavConnectionRequestDto::default()
            };
            let probe_debug = format!("{probe:?}");
            assert!(
                !probe_debug.contains(leaked_secret),
                "credential fragment `{leaked_secret}` leaked from `{url}` in TestWebDavConnectionRequestDto Debug output: {probe_debug}"
            );

            let configure = ConfigureWebDavSyncRequestDto {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncModeDto::Manual,
                url: url.to_owned(),
                username: String::new(),
            };
            let configure_debug = format!("{configure:?}");
            assert!(
                !configure_debug.contains(leaked_secret),
                "credential fragment `{leaked_secret}` leaked from `{url}` in ConfigureWebDavSyncRequestDto Debug output: {configure_debug}"
            );
        }
    }

    #[test]
    fn redact_url_for_debug_blocks_embedded_scheme_ipv6_spoof_and_ambiguous_tail_leaks() {
        let cases: &[(&str, &[&str])] = &[
            (
                "alice:hunter2@dav.example.com/vault?next=https://example.com",
                &["hunter2", "next="],
            ),
            (
                "dav.example.com/vault?token=secret_123&next=https://example.com",
                &["secret_123", "next="],
            ),
            (
                "alice:hunter2@dav.example.com/proxy/https://example.com/dav?k=v",
                &["hunter2", "k=v"],
            ),
            ("alice:hunter2://dav.example.com/vault", &["hunter2"]),
            ("https://alice:p@[ss:secret]/vault", &["secret"]),
            ("[alice:hunter2]/vault", &["hunter2"]),
            (
                "https://alice:p@ss:secret/pw_part2",
                &["secret", "pw_part2"],
            ),
            ("https://alice:pw_part1/pw_part2", &["pw_part1", "pw_part2"]),
            (
                "https://alice:pw_part1/pw_part2?token=tok_secret",
                &["pw_part1", "pw_part2", "tok_secret"],
            ),
            (
                "https://alice:p@ss:secret/pw_part2?token=tok_secret",
                &["secret", "pw_part2", "tok_secret"],
            ),
            (
                "https://alice:p@[dead:beef]/pw_part2",
                &["dead:beef", "pw_part2"],
            ),
            ("[dead:beef]/vault", &["dead:beef"]),
            ("https://[alice:hunter2]/pw_part2", &["hunter2", "pw_part2"]),
            (
                "dav.example.com/proxy/https://alice:hunter2/vault",
                &["hunter2"],
            ),
            ("dav.example.com/alice:hunter2", &["hunter2"]),
            ("//alice:hunter2/vault", &["hunter2"]),
            (
                "https://alice:pw_part1@/pw_part2",
                &["pw_part1", "pw_part2"],
            ),
            (
                "https://alice:pw_part1/pw_part2@/pw_part3",
                &["pw_part1", "pw_part2", "pw_part3"],
            ),
            (
                "https://alice:p@ss\\secret/pw_part2",
                &["secret", "pw_part2"],
            ),
            ("https://alice:123456/pw_part2", &["123456", "pw_part2"]),
            ("https://alice:00123/pw_part2", &["00123", "pw_part2"]),
            ("://alice:hunter2/vault", &["hunter2"]),
            ("123://alice:hunter2/vault", &["hunter2"]),
            (
                "  https://alice:hunter2@dav.example.com/vault  ",
                &["hunter2"],
            ),
            (
                "  alice:hunter2@dav.example.com/vault?next=https://example.com  ",
                &["hunter2", "next="],
            ),
            ("https://:hunter2/pw_part2", &["hunter2", "pw_part2"]),
            (
                "https://alice:pw_part1/pw_part2@[ss:secret]/pw_part3?token=tok_secret",
                &["pw_part1", "pw_part2", "secret", "pw_part3", "tok_secret"],
            ),
        ];

        for (url, forbidden_fragments) in cases {
            let probe = TestWebDavConnectionRequestDto {
                url: Some((*url).to_owned()),
                ..TestWebDavConnectionRequestDto::default()
            };
            let probe_debug = format!("{probe:?}");

            let configure = ConfigureWebDavSyncRequestDto {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncModeDto::Manual,
                url: (*url).to_owned(),
                username: String::new(),
            };
            let configure_debug = format!("{configure:?}");

            for secret in *forbidden_fragments {
                assert!(
                    !probe_debug.contains(secret),
                    "secret `{secret}` leaked from `{url}` in TestWebDavConnectionRequestDto Debug: {probe_debug}"
                );
                assert!(
                    !configure_debug.contains(secret),
                    "secret `{secret}` leaked from `{url}` in ConfigureWebDavSyncRequestDto Debug: {configure_debug}"
                );
            }
        }

        assert_eq!(
            redact_url_for_debug("https://alice:pw_part1/pw_part2?token=tok"),
            "https://[REDACTED]?[REDACTED]"
        );
        assert_eq!(
            redact_url_for_debug("https://alice:p@ss:secret/pw_part2"),
            "https://[REDACTED]"
        );
        assert_eq!(
            redact_url_for_debug("https://alice:hunter2@[2001:db8::1]:8443/dav"),
            "https://[REDACTED]@[2001:db8::1]:8443/dav"
        );
        assert_eq!(
            redact_url_for_debug("https://[2001:db8::1]:8443/dav"),
            "https://[2001:db8::1]:8443/dav"
        );
        assert_eq!(
            redact_url_for_debug("https://alice:hunter2@[::1]/dav?k=v"),
            "https://[REDACTED]@[::1]/dav?[REDACTED]"
        );
        assert_eq!(
            redact_url_for_debug("dav.example.com:8443/vault"),
            "dav.example.com:8443/vault"
        );
        assert_eq!(
            redact_url_for_debug("https://dav.example.com/vault/2026:notes"),
            "https://dav.example.com/vault/2026:notes"
        );
        assert_eq!(
            redact_url_for_debug("HTTPS://alice:hunter2@dav.example.com/vault"),
            "HTTPS://[REDACTED]@dav.example.com/vault"
        );
    }

    #[test]
    fn resolve_sync_conflict_result_dto_deserializes_escaped_rfc8259_index_status() {
        let payload = r#"{
            "conflictCopyPath": null,
            "conflictId": "sc-0123456789abcdef",
            "entityId": null,
            "indexStatus": "cur\u0072ent",
            "relativePath": "Notes/Plan.nom",
            "remainingConflictCount": 0,
            "revision": null,
            "strategy": "keep_local"
        }"#;
        let parsed: ResolveSyncConflictResultDto =
            serde_json::from_str(payload).expect("valid RFC 8259 JSON must deserialize");
        assert_eq!(parsed.index_status, "current");

        // Also verify DeserializeOwned works via owned String buffers and serde_json::Value.
        let owned_payload = payload.to_owned();
        let parsed_owned: ResolveSyncConflictResultDto =
            serde_json::from_str(&owned_payload).expect("owned JSON buffer must deserialize");
        assert_eq!(parsed_owned, parsed);

        let value = serde_json::to_value(&parsed).expect("serialize result dto");
        let parsed_value: ResolveSyncConflictResultDto =
            serde_json::from_value(value).expect("from_value requires DeserializeOwned");
        assert_eq!(parsed_value, parsed);
    }

    #[test]
    fn resolve_sync_conflict_request_dto_validates_bounds_off_lock() {
        let bad_id = ResolveSyncConflictRequestDto {
            block_resolutions: None,
            conflict_id: "../bad".to_owned(),
            expected_revision: None,
            merged_content: None,
            strategy: SyncConflictResolutionStrategyDto::KeepLocal,
        };
        assert!(bad_id.try_into_core().is_err());

        let bad_revision = ResolveSyncConflictRequestDto {
            block_resolutions: None,
            conflict_id: "sc-0123456789abcdef".to_owned(),
            expected_revision: Some("not-a-sha256".to_owned()),
            merged_content: None,
            strategy: SyncConflictResolutionStrategyDto::KeepLocal,
        };
        assert!(bad_revision.try_into_core().is_err());

        let nul_merged = ResolveSyncConflictRequestDto {
            block_resolutions: None,
            conflict_id: "sc-0123456789abcdef".to_owned(),
            expected_revision: None,
            merged_content: Some("bad\0content".to_owned()),
            strategy: SyncConflictResolutionStrategyDto::ApplyManualMerge,
        };
        assert!(nul_merged.try_into_core().is_err());

        let valid = ResolveSyncConflictRequestDto {
            block_resolutions: Some(BTreeMap::from([(
                "0123456789".to_owned(),
                SyncBlockMergeChoiceDto::Local,
            )])),
            conflict_id: "sc-0123456789abcdef".to_owned(),
            expected_revision: None,
            merged_content: Some("@document 0123456789 2026-01-01T00:00:00Z".to_owned()),
            strategy: SyncConflictResolutionStrategyDto::ApplyManualMerge,
        };
        assert!(valid.try_into_core().is_ok());
    }
}
