// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unified domain-scoped Key-Value Settings Store combining:
//! - Non-synced local JSON (`device` `<app_local_data_dir>/settings.json` and `vault_local`
//!   `<app_local_data_dir>/vaults/<vault_id>/settings.json`),
//! - Synced vault `NOM Base 1.0.0` (`vault_shared` `<vault>/.stratomicon/config.nom`),
//! - Strict zero-cross-plugin isolation and Global Store ACL enforcement, and
//! - Pure deterministic 3-way `NOM Sync 1.0.0` block-internal reconciliation ([`SettingsBlockMerger`]).

mod domains;
mod json_codec;
mod merge;
mod nom_codec;
mod registry;
mod service;
mod store;
mod types;

pub(crate) use self::domains::{FILE_HANDLER_EXTERNAL, WEBDAV_SYNC_CONFIG_KEYS};
pub(crate) use self::nom_codec::{StoredNomSettings, VaultSharedFileTarget};
pub(crate) use self::service::{SettingsService, SettingsWriteContext};
pub(crate) use self::store::delete_regular_file_checked;
pub(crate) use self::types::{
    settings_scope_to_json, NomFormatOptions, StoredPluginPolicy, StoredVaultRecord,
    VaultLocalPluginPolicyRevocation, MAX_KNOWN_VAULTS,
};

pub use self::merge::SettingsBlockMerger;
pub use self::registry::DEFAULT_SERVER_BIND_ADDRESS as DEFAULT_SETTINGS_SERVER_BIND_ADDRESS;
pub use self::types::{
    deterministic_plugin_settings_entity_id, json_to_settings_value, settings_value_to_json,
    FiniteFloat, McpEnabledGate, SettingsBucket, SettingsCaller, SettingsDocument,
    SettingsReadResult, SettingsReadView, SettingsScope, SettingsScopeSnapshot, SettingsSnapshot,
    SettingsValue, SettingsWriteOptions, LOCAL_SETTINGS_FILE_NAME, MAX_CORE_SYNCED_SCOPE_BYTES,
    MAX_EXTERNAL_LOCAL_PLUGIN_BYTES, MAX_EXTERNAL_SYNCED_PLUGIN_BYTES, MAX_LOCAL_JSON_DEPTH,
    MAX_LOCAL_SETTINGS_FILE_BYTES, MAX_SETTINGS_ARRAY_ITEMS, MAX_SETTINGS_KEYS_PER_SCOPE,
    MAX_SETTINGS_LIST_ITEMS, MAX_SETTINGS_SCOPES, MAX_SETTINGS_STRING_BYTES,
    MAX_SYNCED_DELETED_RECORDS, MAX_SYNCED_NOM_DEPTH, MAX_SYNCED_RECORD_DEPTH,
    MAX_SYNCED_SETTINGS_FILE_BYTES, MAX_SYNCED_TOTAL_BLOCKS, SETTINGS_JSON_SCHEMA_VERSION,
    SETTINGS_NOM_SPEC_VERSION, VAULT_SHARED_ENTITY_DIRECTIVE,
    VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY, VAULT_SHARED_ROOT_ENTITY_ID,
    VAULT_SHARED_SETTINGS_FILE_NAME, VAULT_SHARED_SETTINGS_SUBDIRECTORY,
};
