// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free data model, bijective value types, scopes, storage buckets, and resource bounds
//! for Stratomicon's unified domain-scoped Key-Value Settings Store.

use std::borrow::Borrow;
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::Arc;

use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};
use stratomicon_library::nom_base::model::is_forbidden_nom_scalar;
use stratomicon_library::{NomUtcTimestamp, PathExclusionSet, Sha256};

use crate::error::CoreError;
use crate::history::{
    HistoryRetentionPolicy, DEFAULT_HISTORY_MAX_AGE_DAYS, DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT,
    DEFAULT_HISTORY_MAX_TOTAL_BYTES, MAX_HISTORY_AGE_DAYS, MAX_HISTORY_ENTRIES_PER_DOCUMENT,
    MAX_HISTORY_TOTAL_BYTES, MIN_HISTORY_AGE_DAYS, MIN_HISTORY_ENTRIES_PER_DOCUMENT,
    MIN_HISTORY_TOTAL_BYTES,
};
use crate::storage::layout::{is_valid_plugin_scope_id, is_valid_settings_domain_id};
use crate::sync::webdav_config::{
    WebDavConfig, WebDavSyncMode, DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
    MAX_WEBDAV_SYNC_INTERVAL_SECONDS, MIN_WEBDAV_SYNC_INTERVAL_SECONDS,
};
use crate::thumbnails::{
    ThumbnailConfig, DEFAULT_THUMBNAIL_CACHE_MAX_MB, DEFAULT_THUMBNAIL_MAX_SOURCE_MB,
    MAX_THUMBNAIL_CACHE_MAX_MB, MAX_THUMBNAIL_MAX_SOURCE_MB, MIN_THUMBNAIL_CACHE_MAX_MB,
    MIN_THUMBNAIL_MAX_SOURCE_MB,
};

/// Canonical JSON filename for local device and per-vault-local settings (`settings.json`).
pub const LOCAL_SETTINGS_FILE_NAME: &str = "settings.json";

/// Maximum combined UTF-8 bytes owned by one Core scope inside `vault_shared` (`64 KiB`).
pub const MAX_CORE_SYNCED_SCOPE_BYTES: usize = 65_536;

/// Maximum combined UTF-8 JSON bytes owned by one External plugin in `device` or `vault_local` (`64 KiB`).
pub const MAX_EXTERNAL_LOCAL_PLUGIN_BYTES: usize = 65_536;

/// Maximum combined canonical UTF-8 NOM bytes owned by one External plugin in `vault_shared` (`16 KiB`).
pub const MAX_EXTERNAL_SYNCED_PLUGIN_BYTES: usize = 16_384;

/// Maximum container nesting depth permitted inside local JSON settings files.
pub const MAX_LOCAL_JSON_DEPTH: usize = 12;

/// Maximum UTF-8 byte length of a local `device` or `vault_local` `settings.json` file (`1 MiB`).
pub const MAX_LOCAL_SETTINGS_FILE_BYTES: usize = 1_048_576;

/// Maximum elements inside a local-only [`SettingsValue::Array`].
pub const MAX_SETTINGS_ARRAY_ITEMS: usize = 128;

/// Maximum direct option keys permitted inside a single scope in one backing tier file.
pub const MAX_SETTINGS_KEYS_PER_SCOPE: usize = 128;

/// Maximum string elements inside a [`SettingsValue::StringList`] (aligned with `NOM-VAL-002`).
pub const MAX_SETTINGS_LIST_ITEMS: usize = 64;

/// Maximum Top-Level scopes permitted inside one backing tier file.
pub const MAX_SETTINGS_SCOPES: usize = 128;

/// Maximum UTF-8 byte length of a single scalar string value inside any settings tier (`4 KiB`).
pub const MAX_SETTINGS_STRING_BYTES: usize = 4_096;

/// Maximum `deleted` tombstones accepted when reading a synced `vault_shared` `config.nom`.
pub const MAX_SYNCED_DELETED_RECORDS: usize = 256;

/// Maximum open-brace nesting depth inside `vault_shared` `config.nom` (`2 + 4 + 1 = 7 <= NOM 8`).
pub const MAX_SYNCED_NOM_DEPTH: usize = 7;

/// Maximum nested [`SettingsValue::Record`] levels inside a `vault_shared` scope block (`4`).
pub const MAX_SYNCED_RECORD_DEPTH: usize = 4;

/// Maximum UTF-8 byte length of `<vault>/.stratomicon/config.nom` (`256 KiB`).
pub const MAX_SYNCED_SETTINGS_FILE_BYTES: usize = 262_144;

/// Maximum total Block nodes (Top-Level plus Nested Sub-Blocks) in `vault_shared` `config.nom`.
pub const MAX_SYNCED_TOTAL_BLOCKS: usize = 1_024;

/// Canonical JSON envelope schema version for `device` and `vault_local` `settings.json`.
pub const SETTINGS_JSON_SCHEMA_VERSION: u32 = 1;

/// Canonical `settings_spec` version for synced `<vault>/.stratomicon/settings.nom` and
/// `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom`.
pub const SETTINGS_NOM_SPEC_VERSION: &str = "1.0.0";

/// Canonical `NOM Base 1.0.0` entity directive for synced vault settings files (`settings`).
pub const VAULT_SHARED_ENTITY_DIRECTIVE: &str = "settings";

/// Subdirectory inside `<vault>/.stratomicon/settings/` storing per-plugin synced `.nom` files.
pub const VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY: &str = "plugins";

/// Deterministic canonical 10-character Base62 `<entity_id>` for singleton `<vault>/.stratomicon/settings.nom`.
pub const VAULT_SHARED_ROOT_ENTITY_ID: &str = "VaultCfg01";

/// Canonical filename for synced global vault settings inside `<vault>/.stratomicon/`.
pub const VAULT_SHARED_SETTINGS_FILE_NAME: &str = "settings.nom";

/// Subdirectory inside `<vault>/.stratomicon/` containing synced plugin settings directories.
pub const VAULT_SHARED_SETTINGS_SUBDIRECTORY: &str = "settings";

/// Default space indentation width used by the raw `.nom` editor and auto-formatter.
pub const DEFAULT_EDITOR_TAB_WIDTH: usize = 4;

/// Maximum space indentation width for `.nom` editing and formatting.
pub const MAX_EDITOR_TAB_WIDTH: usize = 8;

/// Minimum space indentation width for `.nom` editing and formatting.
pub const MIN_EDITOR_TAB_WIDTH: usize = 1;

/// Maximum number of registered vaults stored inside `global:vaults`.
pub(crate) const MAX_KNOWN_VAULTS: usize = 64;

/// Forbidden case-insensitive key substrings rejected across ALL settings scopes and buckets.
const FORBIDDEN_SECRET_SUBSTRINGS: [&str; 10] = [
    "api_key",
    "apikey",
    "authorization",
    "bearer",
    "credential",
    "passwd",
    "password",
    "private_key",
    "secret",
    "token",
];

/// Prefix for deterministic Top-Level `<block_id>`s of Global Store domains inside `vault_shared`.
const NOM_GLOBAL_BLOCK_ID_PREFIX: &str = "g-";

/// Prefix for deterministic Top-Level `<block_id>`s of Plugin spaces inside `vault_shared`.
const NOM_PLUGIN_BLOCK_ID_PREFIX: &str = "p-";

/// Base62 alphabet matching `NOM Base 1.0.0` 10-character entity IDs (`[0-9A-Za-z]{10}`).
const BASE62_ALPHABET: &[u8; 62] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// Suffix for canonical plugin scope directives inside `vault_shared` (`<plugin_id>::settings`).
const NOM_PLUGIN_DIRECTIVE_SUFFIX: &str = "::settings";

/// Domain separation prefix for deterministic per-plugin synced settings `<entity_id>` derivation.
const PLUGIN_SETTINGS_ENTITY_ID_PREFIX: &str = "stratomicon-plugin-settings-v1:";

/// Finite IEEE-754 floating-point number with canonical `-0.0 -> 0.0` normalization and `Eq`/`Hash`.
#[derive(Clone, Copy, Debug)]
pub struct FiniteFloat(f64);

impl FiniteFloat {
    /// Constructs a validated [`FiniteFloat`], rejecting `NaN` and infinities and normalizing `-0.0`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidValue`] when `raw` is not finite.
    pub fn new(raw: f64) -> Result<Self, CoreError> {
        if !raw.is_finite() {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        let normalized = if raw == 0.0 { 0.0 } else { raw };
        Ok(Self(normalized))
    }

    /// Formats this float as a canonical `NOM Base 1.0.0` `BareWord` guaranteed to carry a decimal
    /// point (for example `1.0`, `3.14`) so it never round-trips ambiguously as [`SettingsValue::Int`].
    #[must_use]
    pub fn format_nom(self) -> String {
        let rendered = self.0.to_string();
        if rendered.contains('.') || rendered.contains('e') || rendered.contains('E') {
            rendered
        } else {
            format!("{rendered}.0")
        }
    }

    /// Returns the underlying finite `f64` value.
    #[must_use]
    pub const fn get(self) -> f64 {
        self.0
    }
}

impl Display for FiniteFloat {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(&self.format_nom())
    }
}

impl Eq for FiniteFloat {}

impl Hash for FiniteFloat {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.to_bits().hash(state);
    }
}

impl PartialEq for FiniteFloat {
    fn eq(&self, other: &Self) -> bool {
        self.0.to_bits() == other.0.to_bits()
    }
}

/// Lock-free atomic snapshot of `server.mcp_enabled` shared with transport bridges so MCP
/// endpoints can enforce the toggle without acquiring the [`crate::CoreApi`] mutex.
#[derive(Clone, Debug)]
pub struct McpEnabledGate(Arc<AtomicBool>);

impl McpEnabledGate {
    /// Returns `true` when `server.mcp_enabled` is currently enabled.
    #[must_use]
    pub fn is_enabled(&self) -> bool {
        self.0.load(AtomicOrdering::Relaxed)
    }

    /// Creates a new gate initialized with `enabled`.
    #[must_use]
    pub(crate) fn from_initial(enabled: bool) -> Self {
        Self(Arc::new(AtomicBool::new(enabled)))
    }

    /// Publishes an updated `server.mcp_enabled` state for lock-free readers.
    pub(crate) fn set_enabled(&self, enabled: bool) {
        self.0.store(enabled, AtomicOrdering::Relaxed);
    }
}

/// Physical storage bucket targeting synced `.nom` or non-synced local JSON persistence.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum SettingsBucket {
    /// Device-wide local JSON (`<app_local_data_dir>/settings.json`, never synced).
    Device,
    /// Per-vault local JSON (`<app_local_data_dir>/vaults/<vault_id>/settings.json`, never synced).
    VaultLocal,
    /// Per-vault synced `NOM Base 1.0.0` (`<vault>/.stratomicon/config.nom`, synced via `WebDAV`).
    VaultShared,
}

impl SettingsBucket {
    /// Returns the exact canonical wire token (`"device"`, `"vault_local"`, `"vault_shared"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::VaultLocal => "vault_local",
            Self::VaultShared => "vault_shared",
        }
    }

    /// Parses a canonical bucket wire token.
    #[must_use]
    pub fn from_token(raw: &str) -> Option<Self> {
        match raw {
            "device" => Some(Self::Device),
            "vault_local" => Some(Self::VaultLocal),
            "vault_shared" => Some(Self::VaultShared),
            _ => None,
        }
    }

    /// Returns `true` when this bucket requires an active open vault.
    #[must_use]
    pub const fn is_vault_scoped(self) -> bool {
        matches!(self, Self::VaultLocal | Self::VaultShared)
    }
}

/// Caller identity used by the settings ACL policy registry to enforce zero-cross-plugin isolation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SettingsCaller<'a> {
    /// Sandboxed external plugin holding verified `plugin_id`.
    ExternalPlugin {
        /// Canonical owning plugin identifier.
        plugin_id: &'a str,
    },
    /// Trusted Host Shell or internal Rust Core subsystem.
    Host,
    /// Read-only MCP client.
    Mcp,
    /// Verified first-party Core plugin with manifest-declared Global Store domain access.
    VerifiedCorePlugin {
        /// Global Store domains readable by this Core plugin in addition to public domains.
        global_read_domains: &'a [String],
        /// Global Store domains writable by this Core plugin.
        global_write_domains: &'a [String],
        /// Canonical owning Core plugin identifier.
        plugin_id: &'a str,
    },
}

/// Effective resolved settings snapshot combining defaults, `device`, `vault_shared`, and `vault_local`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettingsDocument {
    scopes: BTreeMap<SettingsScope, BTreeMap<String, SettingsValue>>,
}

impl SettingsDocument {
    /// Creates an empty [`SettingsDocument`] with zero populated scopes.
    #[must_use]
    pub const fn empty() -> Self {
        Self {
            scopes: BTreeMap::new(),
        }
    }

    /// Creates a [`SettingsDocument`] initialized from pre-built scope maps.
    #[must_use]
    pub(crate) const fn from_scopes(
        scopes: BTreeMap<SettingsScope, BTreeMap<String, SettingsValue>>,
    ) -> Self {
        Self { scopes }
    }

    /// Looks up one key inside `scope`.
    #[must_use]
    pub fn get(&self, scope: &SettingsScope, key: &str) -> Option<&SettingsValue> {
        self.scopes.get(scope).and_then(|map| map.get(key))
    }

    /// Reads a boolean value from a Global Store domain without allocating a [`SettingsScope`].
    #[must_use]
    pub fn get_global_bool(&self, domain: &str, key: &str) -> Option<bool> {
        match self.get_global_scope(domain).and_then(|map| map.get(key)) {
            Some(SettingsValue::Bool(flag)) => Some(*flag),
            _ => None,
        }
    }

    /// Reads a signed integer value from a Global Store domain without allocating a [`SettingsScope`].
    #[must_use]
    pub fn get_global_i64(&self, domain: &str, key: &str) -> Option<i64> {
        match self.get_global_scope(domain).and_then(|map| map.get(key)) {
            Some(SettingsValue::Int(number)) => Some(*number),
            _ => None,
        }
    }

    /// Looks up a Global Store domain map in `O(log N)` time without allocating a [`SettingsScope`].
    #[must_use]
    pub fn get_global_scope(&self, domain: &str) -> Option<&BTreeMap<String, SettingsValue>> {
        let lookup = GlobalScopeLookup(domain);
        self.scopes.get(&lookup as &(dyn ScopeLookupKey + '_))
    }

    /// Reads a string value from a Global Store domain without allocating a [`SettingsScope`].
    #[must_use]
    pub fn get_global_str(&self, domain: &str, key: &str) -> Option<&str> {
        match self.get_global_scope(domain).and_then(|map| map.get(key)) {
            Some(SettingsValue::String(text)) => Some(text.as_str()),
            _ => None,
        }
    }

    /// Reads a string-list value from a Global Store domain without allocating a [`SettingsScope`].
    #[must_use]
    pub fn get_global_string_list(&self, domain: &str, key: &str) -> Option<&[String]> {
        match self.get_global_scope(domain).and_then(|map| map.get(key)) {
            Some(SettingsValue::StringList(items)) => Some(items.as_slice()),
            _ => None,
        }
    }

    /// Returns a cloned map of all options stored under `scope` (empty when absent).
    #[must_use]
    pub fn get_scope(&self, scope: &SettingsScope) -> BTreeMap<String, SettingsValue> {
        self.scopes.get(scope).cloned().unwrap_or_default()
    }

    /// Resolves effective local version history retention and exclusion policy from `global:history`.
    #[must_use]
    pub fn history_retention_policy(&self) -> HistoryRetentionPolicy {
        let enabled = self.get_global_bool("history", "enabled").unwrap_or(true);
        let max_entries_per_document =
            match self.get_global_i64("history", "max_entries_per_document") {
                Some(value) if value >= 1 => usize::try_from(value)
                    .unwrap_or(MAX_HISTORY_ENTRIES_PER_DOCUMENT)
                    .clamp(
                        MIN_HISTORY_ENTRIES_PER_DOCUMENT,
                        MAX_HISTORY_ENTRIES_PER_DOCUMENT,
                    ),
                _ => DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT,
            };
        let max_age_days = match self.get_global_i64("history", "max_age_days") {
            Some(value) if value >= 1 => u32::try_from(value)
                .unwrap_or(MAX_HISTORY_AGE_DAYS)
                .clamp(MIN_HISTORY_AGE_DAYS, MAX_HISTORY_AGE_DAYS),
            _ => DEFAULT_HISTORY_MAX_AGE_DAYS,
        };
        let max_total_bytes = match self.get_global_i64("history", "max_total_bytes") {
            Some(value) if value >= 1 => u64::try_from(value)
                .unwrap_or(MAX_HISTORY_TOTAL_BYTES)
                .clamp(MIN_HISTORY_TOTAL_BYTES, MAX_HISTORY_TOTAL_BYTES),
            _ => DEFAULT_HISTORY_MAX_TOTAL_BYTES,
        };
        let excluded_paths = self
            .get_global_string_list("history", "excluded_paths")
            .map_or_default(<[String]>::to_vec);
        HistoryRetentionPolicy {
            enabled,
            excluded_paths,
            max_age_days,
            max_entries_per_document,
            max_total_bytes,
        }
    }

    /// Inserts or overlays `entries` into `scope`, recursively merging [`SettingsValue::Record`] maps.
    pub(crate) fn overlay_scope(
        &mut self,
        scope: SettingsScope,
        entries: &BTreeMap<String, SettingsValue>,
    ) {
        if entries.is_empty() {
            return;
        }
        let target = self.scopes.entry(scope).or_default();
        for (key, value) in entries {
            match (target.get_mut(key), value) {
                (Some(SettingsValue::Record(existing)), SettingsValue::Record(incoming)) => {
                    overlay_record_map(existing, incoming);
                }
                _ => {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
    }

    /// Returns a read-only view of all resolved scopes.
    #[must_use]
    pub const fn scopes(&self) -> &BTreeMap<SettingsScope, BTreeMap<String, SettingsValue>> {
        &self.scopes
    }

    /// Resolves normalized raw `.nom` auto-formatting and tab-width options from `global:editor`.
    #[must_use]
    pub(crate) fn editor_format_options(&self) -> NomFormatOptions {
        let auto_format = self
            .get_global_bool("editor", "auto_format")
            .unwrap_or(true);
        NomFormatOptions {
            auto_format,
            tab_width: self.editor_tab_width(),
        }
    }

    /// Resolves effective raw `.nom` editor indentation width (`1..=8`, default `4`).
    #[must_use]
    pub fn editor_tab_width(&self) -> usize {
        match self.get_global_i64("editor", "tab_width") {
            Some(value) if value >= 1 => usize::try_from(value)
                .unwrap_or(MAX_EDITOR_TAB_WIDTH)
                .clamp(MIN_EDITOR_TAB_WIDTH, MAX_EDITOR_TAB_WIDTH),
            _ => DEFAULT_EDITOR_TAB_WIDTH,
        }
    }

    /// Resolves effective `thumbnails` device cache and source bounds.
    #[must_use]
    pub fn thumbnail_config(&self) -> ThumbnailConfig {
        let max_cache_mb = match self.get_global_i64("thumbnails", "max_cache_mb") {
            Some(value) if value >= 1 => u64::try_from(value)
                .unwrap_or(MAX_THUMBNAIL_CACHE_MAX_MB)
                .clamp(MIN_THUMBNAIL_CACHE_MAX_MB, MAX_THUMBNAIL_CACHE_MAX_MB),
            _ => DEFAULT_THUMBNAIL_CACHE_MAX_MB,
        };
        let max_source_file_mb = match self.get_global_i64("thumbnails", "max_source_file_mb") {
            Some(value) if value >= 1 => u64::try_from(value)
                .unwrap_or(MAX_THUMBNAIL_MAX_SOURCE_MB)
                .clamp(MIN_THUMBNAIL_MAX_SOURCE_MB, MAX_THUMBNAIL_MAX_SOURCE_MB),
            _ => DEFAULT_THUMBNAIL_MAX_SOURCE_MB,
        };
        ThumbnailConfig {
            max_cache_bytes: max_cache_mb.saturating_mul(1_048_576),
            max_source_bytes: max_source_file_mb.saturating_mul(1_048_576),
        }
    }

    /// Resolves effective `sync.tombstone_retention_days` clamped to `1..=3650` (default `30`).
    #[must_use]
    pub fn tombstone_retention_days(&self) -> i64 {
        match self.get_global_i64("sync", "tombstone_retention_days") {
            Some(days) if days >= 1 => days.clamp(1, 3_650),
            _ => 30,
        }
    }

    /// Resolves effective `core.excluded_paths` vault exclusion patterns.
    #[must_use]
    pub fn vault_excluded_paths(&self) -> Vec<String> {
        self.get_global_string_list("core", "excluded_paths")
            .map_or_default(<[String]>::to_vec)
    }

    /// Compiles effective `core.excluded_paths` into a [`PathExclusionSet`].
    #[must_use]
    pub fn vault_exclusion_rules(&self) -> PathExclusionSet {
        let patterns = self.vault_excluded_paths();
        if patterns.is_empty() {
            PathExclusionSet::empty()
        } else {
            PathExclusionSet::new(&patterns)
        }
    }

    /// Resolves effective vault-local `WebDAV` transport configuration from `global:sync`.
    #[must_use]
    pub fn webdav_sync_config(&self) -> WebDavConfig {
        let allow_insecure_local_http = self
            .get_global_bool("sync", "webdav_allow_insecure_local_http")
            .unwrap_or(false);
        let base_path = self
            .get_global_str("sync", "webdav_base_path")
            .map_or_default(str::trim)
            .to_owned();
        let enabled = self
            .get_global_bool("sync", "webdav_enabled")
            .unwrap_or(false);
        let endpoint_url = self
            .get_global_str("sync", "webdav_url")
            .map_or_default(str::trim)
            .to_owned();
        let sync_interval_seconds =
            match self.get_global_i64("sync", "webdav_sync_interval_seconds") {
                Some(seconds) if seconds >= 1 => u64::try_from(seconds)
                    .unwrap_or(MAX_WEBDAV_SYNC_INTERVAL_SECONDS)
                    .clamp(
                        MIN_WEBDAV_SYNC_INTERVAL_SECONDS,
                        MAX_WEBDAV_SYNC_INTERVAL_SECONDS,
                    ),
                _ => DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
            };
        let sync_mode = self
            .get_global_str("sync", "webdav_sync_mode")
            .and_then(WebDavSyncMode::from_str_name)
            .unwrap_or(WebDavSyncMode::Manual);
        let username = self
            .get_global_str("sync", "webdav_username")
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        WebDavConfig {
            allow_insecure_local_http,
            base_path,
            enabled,
            endpoint_url,
            sync_interval_seconds,
            sync_mode,
            username,
            ..WebDavConfig::default()
        }
    }
}

/// Target view for reading settings (`Effective` merged cascade or one isolated bucket).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SettingsReadView {
    /// Exact raw layer stored inside one bucket without merging other tiers or defaults.
    Bucket(SettingsBucket),
    /// Resolved cascade (`vault_local > vault_shared > device > built-in defaults`).
    Effective,
}

/// Result returned by a single-key or full-scope settings read.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettingsReadResult {
    /// All key-value entries in the requested scope when reading a whole scope (`key == None`).
    pub entries: BTreeMap<String, SettingsValue>,
    /// Single value when reading a specific key (`key == Some(...)`).
    pub value: Option<SettingsValue>,
    /// Read view used to answer the query.
    pub view: SettingsReadView,
}

/// Identifies either a central Global Store domain or an isolated Plugin namespace.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum SettingsScope {
    /// Central Global Store domain (`global`, `editor`, `core`, `app`, `sync`, ...).
    Global(String),
    /// Private namespace owned strictly by one plugin (`<plugin_id>`).
    Plugin(String),
}

impl SettingsScope {
    /// Parses a `<scope_directive>` from `vault_shared` `config.nom` back into a [`SettingsScope`].
    #[must_use]
    pub fn from_nom_directive(directive: &str) -> Option<Self> {
        if let Some(plugin_id) = directive.strip_suffix(NOM_PLUGIN_DIRECTIVE_SUFFIX) {
            if is_valid_plugin_scope_name(plugin_id) {
                return Some(Self::Plugin(plugin_id.to_owned()));
            }
            return None;
        }
        if is_valid_global_domain_name(directive) {
            Some(Self::Global(directive.to_owned()))
        } else {
            None
        }
    }

    /// Constructs a validated Global Store domain scope (`global`, `editor`, `core`, ...).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] when `domain` fails identifier validation.
    pub fn global(domain: impl Into<String>) -> Result<Self, CoreError> {
        let name = domain.into();
        if !is_valid_global_domain_name(&name) {
            return Err(CoreError::ConfigInvalidScope);
        }
        Ok(Self::Global(name))
    }

    /// Returns the scope category identifier (`"global"` or `"plugin"`).
    #[must_use]
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::Global(_) => "global",
            Self::Plugin(_) => "plugin",
        }
    }

    /// Returns the validated domain name or plugin identifier.
    #[must_use]
    pub fn name(&self) -> &str {
        match self {
            Self::Global(name) | Self::Plugin(name) => name.as_str(),
        }
    }

    /// Constructs a validated isolated Plugin namespace (`<plugin_id>`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] when `plugin_id` fails identifier validation.
    pub fn plugin(plugin_id: impl Into<String>) -> Result<Self, CoreError> {
        let id = plugin_id.into();
        if !is_valid_plugin_scope_name(&id) {
            return Err(CoreError::ConfigInvalidScope);
        }
        Ok(Self::Plugin(id))
    }

    /// Computes the deterministic Top-Level `<block_id>` for `vault_shared` `config.nom`
    /// (`g-<domain>` or `p-<plugin_id>`), preventing duplicate scope blocks on concurrent sync.
    #[must_use]
    pub fn to_nom_block_id(&self) -> String {
        match self {
            Self::Global(name) => format!("{NOM_GLOBAL_BLOCK_ID_PREFIX}{name}"),
            Self::Plugin(id) => format!("{NOM_PLUGIN_BLOCK_ID_PREFIX}{id}"),
        }
    }

    /// Computes the canonical `NOM Base 1.0.0` Top-Level `<scope_directive>`
    /// (`<domain>` or `<plugin_id>::config`).
    #[must_use]
    pub fn to_nom_directive(&self) -> String {
        match self {
            Self::Global(name) => name.clone(),
            Self::Plugin(id) => format!("{id}{NOM_PLUGIN_DIRECTIVE_SUFFIX}"),
        }
    }

    /// Validates this scope identifier against Global or Plugin namespace rules.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] when invalid.
    pub fn validate(&self) -> Result<(), CoreError> {
        let valid = match self {
            Self::Global(name) => is_valid_global_domain_name(name),
            Self::Plugin(id) => is_valid_plugin_scope_name(id),
        };
        if valid {
            Ok(())
        } else {
            Err(CoreError::ConfigInvalidScope)
        }
    }
}

/// Zero-allocation borrowed lookup key targeting [`SettingsScope::Global`] inside a [`BTreeMap`].
struct GlobalScopeLookup<'a>(&'a str);

/// Private lookup key trait preserving exact [`SettingsScope`] `Ord`/`Eq` ordering for `O(log N)`
/// borrowed `BTreeMap::get` lookups without allocating a `String`.
trait ScopeLookupKey {
    fn scope_parts(&self) -> (u8, &str);
}

impl ScopeLookupKey for GlobalScopeLookup<'_> {
    fn scope_parts(&self) -> (u8, &str) {
        (0, self.0)
    }
}

impl ScopeLookupKey for SettingsScope {
    fn scope_parts(&self) -> (u8, &str) {
        match self {
            Self::Global(name) => (0, name.as_str()),
            Self::Plugin(id) => (1, id.as_str()),
        }
    }
}

impl<'a> Borrow<dyn ScopeLookupKey + 'a> for SettingsScope {
    fn borrow(&self) -> &(dyn ScopeLookupKey + 'a) {
        self
    }
}

impl PartialEq for dyn ScopeLookupKey + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.scope_parts() == other.scope_parts()
    }
}

impl Eq for dyn ScopeLookupKey + '_ {}

impl PartialOrd for dyn ScopeLookupKey + '_ {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for dyn ScopeLookupKey + '_ {
    fn cmp(&self, other: &Self) -> Ordering {
        self.scope_parts().cmp(&other.scope_parts())
    }
}

/// Snapshot returned after mutating a scope inside one bucket.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettingsScopeSnapshot {
    /// Bucket modified by the mutation.
    pub bucket: SettingsBucket,
    /// Raw key-value entries currently stored in `bucket` for `scope`.
    pub bucket_entries: BTreeMap<String, SettingsValue>,
    /// Effective resolved key-value entries for `scope` across all active tiers.
    pub effective_entries: BTreeMap<String, SettingsValue>,
    /// Target scope mutated.
    pub scope: SettingsScope,
}

/// Complete multi-tier settings snapshot exposed to Host Shell and read-only MCP inspection.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettingsSnapshot {
    /// Active local `device` `settings.json` path when persistence is attached.
    pub device_path: Option<String>,
    /// Effective resolved document across defaults, `device`, `vault_shared`, and `vault_local`.
    pub effective: SettingsDocument,
    /// Active `vault_local` `settings.json` path when a vault is open.
    pub vault_local_path: Option<String>,
    /// Active `vault_shared` `<vault>/.stratomicon/config.nom` path when a vault is open.
    pub vault_shared_path: Option<String>,
    /// Optional non-fatal diagnostic code when `<vault>/.stratomicon/config.nom` failed to load.
    pub vault_shared_warning: Option<String>,
}

/// Bijective value stored inside the unified Key-Value Settings Store.
///
/// Every non-`Array` variant round-trips losslessly across both local JSON (`device` / `vault_local`)
/// and synced `NOM Base 1.0.0` (`vault_shared`). Structured [`SettingsValue::Array`] values are
/// permitted exclusively in local JSON buckets (`device` / `vault_local`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SettingsValue {
    /// Ordered heterogeneous or structured array (local JSON buckets only; forbidden in `vault_shared`).
    Array(Vec<Self>),
    /// Boolean flag (`true` or `false`).
    Bool(bool),
    /// Finite IEEE-754 floating-point number (normalized `-0.0 -> 0.0`).
    Float(FiniteFloat),
    /// Signed 64-bit integer.
    Int(i64),
    /// Keyed structured map (`BTreeMap` for deterministic serialization and recursive 3-way merge).
    Record(BTreeMap<String, Self>),
    /// Bounded UTF-8 string value.
    String(String),
    /// Bounded ordered list of UTF-8 strings (`0..=64` items; bijective in JSON and `NOM Base 1.0.0`).
    StringList(Vec<String>),
}

impl SettingsValue {
    /// Parses a [`JsonValue`] into a validated [`SettingsValue`] for `bucket`, rejecting nulls,
    /// prototype keys, secret keys, non-finite numbers, and excessive depth/size.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when parsing or bound validation fails.
    pub fn from_json_value(raw: &JsonValue, bucket: SettingsBucket) -> Result<Self, CoreError> {
        let parsed = parse_json_value_bounded(raw, bucket, 0)?;
        parsed.validate_for_bucket(bucket)?;
        Ok(parsed)
    }

    /// Converts this value into its canonical [`JsonValue`] representation.
    #[must_use]
    pub fn to_json_value(&self) -> JsonValue {
        match self {
            Self::Array(items) => JsonValue::Array(items.iter().map(Self::to_json_value).collect()),
            Self::Bool(flag) => JsonValue::Bool(*flag),
            Self::Float(number) => {
                JsonNumber::from_f64(number.get()).map_or(JsonValue::Null, JsonValue::Number)
            }
            Self::Int(number) => JsonValue::from(*number),
            Self::Record(map) => {
                let mut object = JsonMap::with_capacity(map.len());
                for (key, value) in map {
                    object.insert(key.clone(), value.to_json_value());
                }
                JsonValue::Object(object)
            }
            Self::String(text) => JsonValue::String(text.clone()),
            Self::StringList(items) => JsonValue::Array(
                items
                    .iter()
                    .map(|item| JsonValue::String(item.clone()))
                    .collect(),
            ),
        }
    }

    /// Validates value bounds, key grammar, secret hygiene, control characters, and bucket rules.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when any structural, security, or size constraint is violated.
    pub fn validate_for_bucket(&self, bucket: SettingsBucket) -> Result<(), CoreError> {
        validate_value_recursive(self, bucket, 0)
    }
}

/// Write parameters targeting an explicit storage bucket and optional `vault_epoch` guard.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SettingsWriteOptions {
    /// Explicit physical storage bucket (`Device`, `VaultLocal`, or `VaultShared`).
    pub bucket: SettingsBucket,
    /// Optional active vault lifecycle epoch rejecting stale in-flight writes after vault switch.
    pub expected_vault_epoch: Option<u64>,
}

impl SettingsWriteOptions {
    /// Creates write options targeting `bucket` without an epoch guard.
    #[must_use]
    pub const fn new(bucket: SettingsBucket) -> Self {
        Self {
            bucket,
            expected_vault_epoch: None,
        }
    }

    /// Attaches an `expected_vault_epoch` guard to reject stale vault-scoped mutations.
    #[must_use]
    pub const fn with_expected_vault_epoch(mut self, epoch: u64) -> Self {
        self.expected_vault_epoch = Some(epoch);
        self
    }
}

/// Normalized `.nom` formatting preferences derived from `global:editor`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct NomFormatOptions {
    /// Whether valid raw `.nom` saves reformat and re-indent source text before writing to disk.
    pub(crate) auto_format: bool,
    /// Number of ASCII spaces emitted per indentation level (`1..=8`).
    pub(crate) tab_width: usize,
}

impl Default for NomFormatOptions {
    fn default() -> Self {
        Self {
            auto_format: true,
            tab_width: DEFAULT_EDITOR_TAB_WIDTH,
        }
    }
}

/// Persisted per-plugin policy record stored inside `global:plugins.policies.<plugin_id>`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct StoredPluginPolicy {
    /// Sorted list of explicitly approved desktop host permissions (`clipboard:*`, `system_fs:*`, `os:launch`).
    pub(crate) approved_permissions: Vec<String>,
    /// True when an `approved_permissions` field appeared explicitly in the source policy record.
    pub(crate) approved_permissions_present: bool,
    /// Explicit enablement flag (`Some(false)` disables; `None` or `Some(true)` enables).
    pub(crate) enabled: Option<bool>,
    /// Optional UTC timestamp when desktop host permissions were approved.
    pub(crate) permissions_approved_at: Option<NomUtcTimestamp>,
    /// Optional 64-char lowercase SHA-256 hex digest pinned when desktop host permissions were approved.
    pub(crate) permissions_sha256: Option<String>,
    /// True when external WASM execution was explicitly approved by the user.
    pub(crate) wasm_approved: bool,
    /// Optional UTC timestamp when `wasm_approved` was granted.
    pub(crate) wasm_approved_at: Option<NomUtcTimestamp>,
    /// True when a `wasm_approved` field appeared explicitly in the source policy record.
    pub(crate) wasm_approved_present: bool,
    /// Optional 64-char lowercase SHA-256 hex digest pinned at WASM approval time.
    pub(crate) wasm_sha256: Option<String>,
}

/// Persisted registered vault entry stored inside `global:vaults.entries`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredVaultRecord {
    /// Stable 10-character Base62 vault identifier (`[0-9A-Za-z]{10}`).
    pub(crate) id: String,
    /// Display name derived from the vault directory basename.
    pub(crate) name: String,
    /// Normalized full directory path on disk.
    pub(crate) path: String,
}

/// Targeted revocation applied to an active `vault_local` `global:plugins` override so explicit
/// user revocations take durable effect without modifying unrelated `vault_local` settings.
#[derive(Clone, Copy)]
pub(crate) enum VaultLocalPluginPolicyRevocation<'a> {
    /// Remove a `vault_local` `allow_external: true` grant while leaving explicit denies intact.
    AllowExternal,
    /// Clear `vault_local` host-permission grants and SHA-256 pins for `plugin_id` so the
    /// updated device approval and current package digest take deterministic effect.
    HostPermissions {
        /// Canonical plugin identifier targeted by the host-permission update.
        plugin_id: &'a str,
    },
    /// Remove a `vault_local` `enabled: true` override for `plugin_id` while leaving explicit denies intact.
    PluginEnabled {
        /// Canonical plugin identifier being disabled.
        plugin_id: &'a str,
    },
    /// Remove a `vault_local` `wasm_approved: true` grant and SHA-256 pin for `plugin_id`
    /// while leaving explicit `wasm_approved: false` denies intact.
    WasmApproval {
        /// Canonical plugin identifier whose WASM approval is updated or revoked.
        plugin_id: &'a str,
    },
}

/// Parses a [`JsonValue`] into a validated [`SettingsValue`] for `bucket`.
///
/// # Errors
///
/// Returns [`CoreError`] when parsing, key hygiene, or bucket bound checks fail.
pub fn json_to_settings_value(
    raw: &JsonValue,
    bucket: SettingsBucket,
) -> Result<SettingsValue, CoreError> {
    SettingsValue::from_json_value(raw, bucket)
}

/// Converts a [`SettingsValue`] into its canonical [`JsonValue`] representation.
#[must_use]
pub fn settings_value_to_json(value: &SettingsValue) -> JsonValue {
    value.to_json_value()
}

/// Converts a scoped settings map into a deterministic [`JsonMap`].
#[must_use]
pub(crate) fn settings_scope_to_json(
    entries: &BTreeMap<String, SettingsValue>,
) -> JsonMap<String, JsonValue> {
    let mut map = JsonMap::with_capacity(entries.len());
    for (key, value) in entries {
        map.insert(key.clone(), value.to_json_value());
    }
    map
}

/// Returns `true` when `key` matches any forbidden credential/secret substring (case-insensitive).
#[must_use]
pub(crate) fn is_forbidden_secret_key(key: &str) -> bool {
    let key_bytes = key.as_bytes();
    FORBIDDEN_SECRET_SUBSTRINGS.iter().any(|forbidden| {
        key_bytes
            .windows(forbidden.len())
            .any(|window| window.eq_ignore_ascii_case(forbidden.as_bytes()))
    })
}

/// Validates a nested [`SettingsValue::Record`] key (`[0-9A-Za-z_-]{1,64}`), rejecting prototype keys.
#[must_use]
pub(crate) fn is_valid_record_key(key: &str) -> bool {
    if key.is_empty() || key.len() > 64 || matches!(key, "__proto__" | "constructor" | "prototype")
    {
        return false;
    }
    key.bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Validates a nested [`SettingsValue::Record`] key for `bucket`: `VaultShared` enforces strict
/// `NOM Base 1.0.0` identifier characters (`[0-9A-Za-z_-]{1,64}`), while local JSON buckets
/// (`Device` / `VaultLocal`) additionally allow `:` for namespaced keys (such as context-menu profiles).
#[must_use]
pub(crate) fn is_valid_record_key_for_bucket(key: &str, bucket: SettingsBucket) -> bool {
    if bucket == SettingsBucket::VaultShared {
        return is_valid_record_key(key);
    }
    if key.is_empty() || key.len() > 64 || matches!(key, "__proto__" | "constructor" | "prototype")
    {
        return false;
    }
    key.bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'-'))
}

/// Validates a top-level scope key (`[a-z][a-z0-9_-]{0,63}`), rejecting prototype keys.
#[must_use]
pub(crate) fn is_valid_top_level_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 64
        || matches!(key, "__proto__" | "constructor" | "prototype")
    {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'_' || *byte == b'-'
    })
}

/// Computes the deterministic 10-character Base62 `NOM Base 1.0.0` `<entity_id>` for
/// `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom`, preventing offline `EntityMismatch`
/// when two devices create the same plugin settings file independently.
#[must_use]
pub fn deterministic_plugin_settings_entity_id(plugin_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(PLUGIN_SETTINGS_ENTITY_ID_PREFIX.as_bytes());
    hasher.update(plugin_id.as_bytes());
    let digest = hasher.finalize();
    let mut encoded = String::with_capacity(10);
    for byte in digest.iter().take(10) {
        let index = usize::from(*byte) % BASE62_ALPHABET.len();
        encoded.push(char::from(BASE62_ALPHABET[index]));
    }
    encoded
}

/// Returns `true` when `name` is a valid Global Store domain name (`[a-z][a-z0-9-]{0,31}`).
#[must_use]
pub(crate) fn is_valid_global_domain_name(name: &str) -> bool {
    is_valid_settings_domain_id(name)
}

/// Returns `true` when `plugin_id` is a valid plugin namespace (`[a-z][a-z0-9-]{0,31}`, `!= "core"`).
#[must_use]
pub(crate) fn is_valid_plugin_scope_name(plugin_id: &str) -> bool {
    is_valid_plugin_scope_id(plugin_id)
}

/// Recursively overlays `incoming` record keys onto `target`, merging nested records by key.
fn overlay_record_map(
    target: &mut BTreeMap<String, SettingsValue>,
    incoming: &BTreeMap<String, SettingsValue>,
) {
    for (key, value) in incoming {
        match (target.get_mut(key), value) {
            (Some(SettingsValue::Record(existing)), SettingsValue::Record(nested)) => {
                overlay_record_map(existing, nested);
            }
            _ => {
                target.insert(key.clone(), value.clone());
            }
        }
    }
}

/// Recursively parses a [`JsonValue`] into a [`SettingsValue`] with upfront depth and size guards.
fn parse_json_value_bounded(
    raw: &JsonValue,
    bucket: SettingsBucket,
    depth: usize,
) -> Result<SettingsValue, CoreError> {
    let max_depth = if bucket == SettingsBucket::VaultShared {
        MAX_SYNCED_RECORD_DEPTH
    } else {
        MAX_LOCAL_JSON_DEPTH
    };
    match raw {
        JsonValue::Bool(flag) => Ok(SettingsValue::Bool(*flag)),
        JsonValue::Number(number) => {
            if let Some(integer) = number.as_i64() {
                Ok(SettingsValue::Int(integer))
            } else if let Some(float_value) = number.as_f64() {
                Ok(SettingsValue::Float(FiniteFloat::new(float_value)?))
            } else {
                Err(CoreError::ConfigInvalidValue { line: 1 })
            }
        }
        JsonValue::String(text) => {
            validate_settings_string(text)?;
            Ok(SettingsValue::String(text.clone()))
        }
        JsonValue::Array(items) => {
            let all_strings = items.iter().all(JsonValue::is_string);
            if all_strings {
                if items.len() > MAX_SETTINGS_LIST_ITEMS {
                    return Err(CoreError::ConfigValueTooLarge {
                        length: items.len(),
                        max_length: MAX_SETTINGS_LIST_ITEMS,
                    });
                }
                let mut strings = Vec::with_capacity(items.len());
                for item in items {
                    if let JsonValue::String(text) = item {
                        validate_settings_string(text)?;
                        strings.push(text.clone());
                    }
                }
                return Ok(SettingsValue::StringList(strings));
            }
            if bucket == SettingsBucket::VaultShared {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            if depth >= max_depth {
                return Err(CoreError::ConfigValueTooLarge {
                    length: depth + 1,
                    max_length: max_depth,
                });
            }
            if items.len() > MAX_SETTINGS_ARRAY_ITEMS {
                return Err(CoreError::ConfigValueTooLarge {
                    length: items.len(),
                    max_length: MAX_SETTINGS_ARRAY_ITEMS,
                });
            }
            let mut parsed_items = Vec::with_capacity(items.len());
            for item in items {
                parsed_items.push(parse_json_value_bounded(item, bucket, depth + 1)?);
            }
            Ok(SettingsValue::Array(parsed_items))
        }
        JsonValue::Object(map) => {
            if depth >= max_depth {
                return Err(CoreError::ConfigValueTooLarge {
                    length: depth + 1,
                    max_length: max_depth,
                });
            }
            if map.len() > MAX_SETTINGS_KEYS_PER_SCOPE {
                return Err(CoreError::ConfigMaxOptionsExceeded {
                    max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
                });
            }
            let mut record = BTreeMap::new();
            for (key, value) in map {
                if !is_valid_record_key_for_bucket(key, bucket) || is_forbidden_secret_key(key) {
                    return Err(CoreError::ConfigInvalidKey);
                }
                let parsed = parse_json_value_bounded(value, bucket, depth + 1)?;
                record.insert(key.clone(), parsed);
            }
            Ok(SettingsValue::Record(record))
        }
        JsonValue::Null => Err(CoreError::ConfigInvalidValue { line: 1 }),
    }
}

/// Validates string byte length and rejects control/BiDi scalars forbidden by `NOM Base 1.0.0`.
pub(crate) fn validate_settings_string(text: &str) -> Result<(), CoreError> {
    if text.len() > MAX_SETTINGS_STRING_BYTES {
        return Err(CoreError::ConfigValueTooLarge {
            length: text.len(),
            max_length: MAX_SETTINGS_STRING_BYTES,
        });
    }
    if text.chars().any(is_forbidden_nom_scalar) {
        return Err(CoreError::ConfigControlCharacter { line: 1 });
    }
    Ok(())
}

/// Recursively enforces bounds, key grammar, secret hygiene, and bucket constraints on a value.
fn validate_value_recursive(
    value: &SettingsValue,
    bucket: SettingsBucket,
    depth: usize,
) -> Result<(), CoreError> {
    let max_depth = if bucket == SettingsBucket::VaultShared {
        MAX_SYNCED_RECORD_DEPTH
    } else {
        MAX_LOCAL_JSON_DEPTH
    };
    match value {
        SettingsValue::Bool(_) | SettingsValue::Int(_) | SettingsValue::Float(_) => Ok(()),
        SettingsValue::String(text) => validate_settings_string(text),
        SettingsValue::StringList(items) => {
            if items.len() > MAX_SETTINGS_LIST_ITEMS {
                return Err(CoreError::ConfigValueTooLarge {
                    length: items.len(),
                    max_length: MAX_SETTINGS_LIST_ITEMS,
                });
            }
            for item in items {
                validate_settings_string(item)?;
            }
            Ok(())
        }
        SettingsValue::Array(items) => {
            if bucket == SettingsBucket::VaultShared {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            if depth >= max_depth {
                return Err(CoreError::ConfigValueTooLarge {
                    length: depth + 1,
                    max_length: max_depth,
                });
            }
            if items.len() > MAX_SETTINGS_ARRAY_ITEMS {
                return Err(CoreError::ConfigValueTooLarge {
                    length: items.len(),
                    max_length: MAX_SETTINGS_ARRAY_ITEMS,
                });
            }
            for item in items {
                validate_value_recursive(item, bucket, depth + 1)?;
            }
            Ok(())
        }
        SettingsValue::Record(map) => {
            if depth >= max_depth {
                return Err(CoreError::ConfigValueTooLarge {
                    length: depth + 1,
                    max_length: max_depth,
                });
            }
            if map.len() > MAX_SETTINGS_KEYS_PER_SCOPE {
                return Err(CoreError::ConfigMaxOptionsExceeded {
                    max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
                });
            }
            for (key, entry_value) in map {
                if !is_valid_record_key_for_bucket(key, bucket) || is_forbidden_secret_key(key) {
                    return Err(CoreError::ConfigInvalidKey);
                }
                validate_value_recursive(entry_value, bucket, depth + 1)?;
            }
            Ok(())
        }
    }
}

/// Validates a top-level scope key, rejecting prototype keys and secret-named keys.
pub(crate) fn validate_scope_key(scope: &SettingsScope, key: &str) -> Result<(), CoreError> {
    scope.validate()?;
    let valid_syntax = match scope {
        SettingsScope::Global(domain) if domain == "file-handling" => is_valid_record_key(key),
        SettingsScope::Global(_) | SettingsScope::Plugin(_) => is_valid_top_level_key(key),
    };
    if !valid_syntax || is_forbidden_secret_key(key) {
        return Err(CoreError::ConfigInvalidKey);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_global_scope_performs_exact_lookup_without_confusing_plugin_scopes() {
        let mut scopes = BTreeMap::new();
        let mut core_entries = BTreeMap::new();
        core_entries.insert(
            "mode".to_owned(),
            SettingsValue::String("strict".to_owned()),
        );
        let mut editor_entries = BTreeMap::new();
        editor_entries.insert("tab_width".to_owned(), SettingsValue::Int(4));
        let mut plugin_entries = BTreeMap::new();
        plugin_entries.insert(
            "mode".to_owned(),
            SettingsValue::String("plugin-shadow".to_owned()),
        );
        scopes.insert(SettingsScope::Global("core".to_owned()), core_entries);
        scopes.insert(SettingsScope::Global("editor".to_owned()), editor_entries);
        scopes.insert(SettingsScope::Plugin("core".to_owned()), plugin_entries);
        scopes.insert(
            SettingsScope::Plugin("only-plugin".to_owned()),
            BTreeMap::new(),
        );

        let document = SettingsDocument::from_scopes(scopes);
        assert_eq!(document.get_global_str("core", "mode"), Some("strict"));
        assert_eq!(document.get_global_i64("editor", "tab_width"), Some(4));
        assert!(
            document.get_global_scope("only-plugin").is_none(),
            "plugin scope must never match get_global_scope"
        );
        assert!(document.get_global_scope("missing").is_none());
    }
}
