// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `STRAT-PLUGIN 0.3.0` `plugin.nom` manifest types, path checks, validation, and `NOM Base 1.0.0` decoder.

mod blocks;
pub(crate) mod parser;
pub(crate) mod paths;
pub(crate) mod types;
pub(crate) mod validate;

pub use self::parser::parse_plugin_manifest;
pub use self::paths::{
    normalize_plugin_relative_path, validate_manifest_runtime_path, validate_vault_seed_target_path,
};
pub use self::types::{
    BlockHandlerSpec, ConfigSectionSpec, ConfigTierPolicy, EntityHandlerSpec, FileHandlerMode,
    FileHandlerSpec, PluginManifest, PluginOrigin, PluginPermission, RulesetDeclSpec, UiRegion,
    UiSlotAlignment, UiSlotSpec, UiSpec, VaultSeedSpec, ViewDeclSpec, WasmDependencyMode, WasmMode,
    WasmSpec, DEFAULT_HANDLER_PRIORITY, DEFAULT_UI_SLOT_ORDER, MAX_MANIFEST_BLOCK_HANDLERS,
    MAX_MANIFEST_BYTES, MAX_MANIFEST_CONFIG_SECTIONS, MAX_MANIFEST_DEPTH,
    MAX_MANIFEST_ENTITY_HANDLERS, MAX_MANIFEST_FILE_HANDLERS, MAX_MANIFEST_HANDLER_TARGETS,
    MAX_MANIFEST_RULESETS, MAX_MANIFEST_UI_SLOTS, MAX_MANIFEST_VAULT_SEEDS, MAX_MANIFEST_VIEWS,
    MAX_RULESET_FILE_BYTES, MAX_SEED_FILE_BYTES, PLUGIN_MANIFEST_FILE_NAME, PLUGIN_SPEC_VERSION,
};
pub use self::validate::{is_valid_custom_element_tag, is_valid_plugin_identifier};
