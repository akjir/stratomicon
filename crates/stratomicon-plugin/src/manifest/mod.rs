// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `STRAT-PLUGIN 0.5.0` `plugin.nom` manifest types, path checks, validation, and `NOM Base 1.0.0` decoder.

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
    BlockHandlerSpec, ConfigSectionSpec, EntityHandlerSpec, FileHandlerMode, FileHandlerSpec,
    LinkHandlerSpec, LinkTargetKind, PluginManifest, PluginOrigin, PluginPermission,
    RulesetDeclSpec, SettingsSectionBucket, SlotPlacement, ThumbnailProviderSpec, UiRegion,
    UiSlotSpec, UiSpec, VaultSeedSpec, ViewDeclSpec, WasmDependencyMode, WasmMode, WasmSpec,
    WindowCapability, WindowMode, DEFAULT_HANDLER_PRIORITY, DEFAULT_UI_SLOT_ORDER,
    DEFAULT_WINDOW_MIN_HEIGHT, DEFAULT_WINDOW_MIN_WIDTH, MAX_MANIFEST_BLOCK_HANDLERS,
    MAX_MANIFEST_BYTES, MAX_MANIFEST_CONFIG_SECTIONS, MAX_MANIFEST_DEPENDENCIES,
    MAX_MANIFEST_DEPTH, MAX_MANIFEST_ENTITY_HANDLERS, MAX_MANIFEST_FILE_HANDLERS,
    MAX_MANIFEST_GLOBAL_DOMAINS, MAX_MANIFEST_HANDLER_TARGETS, MAX_MANIFEST_LINK_HANDLERS,
    MAX_MANIFEST_RULESETS, MAX_MANIFEST_SLOT_CAPABILITIES, MAX_MANIFEST_THUMBNAIL_PROVIDERS,
    MAX_MANIFEST_UI_SLOTS, MAX_MANIFEST_VAULT_SEEDS, MAX_MANIFEST_VIEWS, MAX_RULESET_FILE_BYTES,
    MAX_SEED_FILE_BYTES, MAX_WINDOW_MIN_HEIGHT, MAX_WINDOW_MIN_WIDTH, MIN_WINDOW_MIN_HEIGHT,
    MIN_WINDOW_MIN_WIDTH, PLUGIN_MANIFEST_FILE_NAME, PLUGIN_SPEC_VERSION,
};
pub use self::validate::{is_valid_custom_element_tag, is_valid_plugin_identifier};
