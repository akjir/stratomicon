// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for loaded plugin descriptors and trust policy status.

use serde::Serialize;
use stratomicon_core::{
    ConfigSectionSpec, FileHandlerSpec, PluginDescriptor, PluginPermission, RulesetDeclSpec,
    SyncRuleSpec, UiSlotSpec, UiSpec,
};

/// Serializable plugin metadata DTO returned by `list_plugins` and policy mutations.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDescriptorDto {
    /// True when the plugin is currently active under user preference and trust policy.
    pub active: bool,
    /// Declared `STRAT-CONFIG 0.8.0` configuration sections and tier policies.
    pub config_sections: Vec<ConfigSectionSpec>,
    /// Plugin description from `plugin.nom`.
    pub description: String,
    /// Persisted user enablement preference (`true` for mandatory Core plugins).
    pub enabled: bool,
    /// Declared file handlers.
    pub file_handlers: Vec<FileHandlerSpec>,
    /// Stable lowercase plugin identifier.
    pub id: String,
    /// Human-readable display name.
    pub name: String,
    /// Provenance string (`core` or `external`).
    pub origin: &'static str,
    /// Backing package format (`archive`, `directory`, or `inline`).
    pub package_format: &'static str,
    /// Optional canonical SHA-256 hex digest computed for the plugin package.
    pub package_sha256: Option<String>,
    /// Declared capability permission strings.
    pub permissions: Vec<&'static str>,
    /// True when this bundled Core plugin is mandatory and always active.
    pub required: bool,
    /// Risk category identifier (`declarative_only`, `inspectable_script`, or `opaque_wasm`).
    pub risk_category: String,
    /// Sentence-case UI badge label (`Low`, `Medium`, or `High (WASM)`).
    pub risk_label: &'static str,
    /// Lowercase risk level identifier (`low`, `medium`, or `high`).
    pub risk_level: &'static str,
    /// Declared `STRAT-RULESET 0.5.0` `.nom` files bundled with this plugin.
    pub rulesets: Vec<RulesetDeclSpec>,
    /// Operational lifecycle status (`active`, `active_without_wasm`, `disabled`, `disabled_by_external_policy`, `disabled_by_wasm`, or `pending_wasm_approval`).
    pub status: &'static str,
    /// Optional declarative sync rules.
    pub sync: Option<SyncRuleSpec>,
    /// Optional vanilla Web Component UI metadata.
    pub ui: Option<UiSpec>,
    /// Declared App Shell UI slot contributions.
    pub ui_slots: Vec<UiSlotSpec>,
    /// Semantic version string.
    pub version: String,
    /// True when WASM is approved for this plugin (explicit opt-in for external plugins, implicit for Core WASM).
    pub wasm_approved: bool,
    /// True when the compiled `.wasm` file is available on disk or in memory.
    pub wasm_artifact_available: bool,
    /// Declared WASM command identifiers.
    pub wasm_commands: Vec<String>,
    /// True when the manifest declares a `wasm` section.
    pub wasm_declared: bool,
    /// True when WASM is permitted by trust policy and ready to execute.
    pub wasm_enabled: bool,
    /// Effective WebAssembly dependency mode (`none`, `optional`, or `required`).
    pub wasm_mode: &'static str,
}

impl From<PluginDescriptor> for PluginDescriptorDto {
    fn from(descriptor: PluginDescriptor) -> Self {
        Self {
            active: descriptor.active,
            config_sections: descriptor.config_sections,
            description: descriptor.description,
            enabled: descriptor.enabled,
            file_handlers: descriptor.file_handlers,
            id: descriptor.id,
            name: descriptor.name,
            origin: descriptor.origin.as_str(),
            package_format: descriptor.package_format.as_str(),
            package_sha256: descriptor.package_sha256,
            permissions: descriptor
                .permissions
                .into_iter()
                .map(PluginPermission::as_str)
                .collect(),
            required: descriptor.required,
            risk_category: descriptor.risk_category,
            risk_label: descriptor.risk_level.display_label(),
            risk_level: descriptor.risk_level.as_str(),
            rulesets: descriptor.rulesets,
            status: descriptor.status.as_str(),
            sync: descriptor.sync,
            ui: descriptor.ui,
            ui_slots: descriptor.ui_slots,
            version: descriptor.version,
            wasm_approved: descriptor.wasm_approved,
            wasm_artifact_available: descriptor.wasm_artifact_available,
            wasm_commands: descriptor.wasm_commands,
            wasm_declared: descriptor.wasm_declared,
            wasm_enabled: descriptor.wasm_enabled,
            wasm_mode: descriptor.wasm_mode.as_str(),
        }
    }
}
