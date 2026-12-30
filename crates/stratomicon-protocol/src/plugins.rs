// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for loaded plugin descriptors and trust policy status.

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    BlockHandlerSpec, ConfigSectionSpec, DeclarativeViewDiagnostic, DeclarativeViewSpec,
    EntityHandlerSpec, FileHandlerSpec, LinkHandlerSpec, PluginDescriptor, PluginPermission,
    PluginSecretScope, RulesetDeclSpec, SyncRuleSpec, ThumbnailProviderSpec, UiSlotSpec, UiSpec,
    VaultSeedSpec, ViewDeclSpec,
};

/// Serializable scope discriminator controlling plugin secret isolation (`"device"` or `"vault"`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginSecretScopeDto {
    /// Secret scoped strictly to this plugin across the local device.
    Device,
    /// Secret scoped strictly to this plugin and the active vault.
    #[default]
    Vault,
}

impl From<PluginSecretScope> for PluginSecretScopeDto {
    fn from(scope: PluginSecretScope) -> Self {
        match scope {
            PluginSecretScope::Device => Self::Device,
            PluginSecretScope::Vault => Self::Vault,
        }
    }
}

impl From<PluginSecretScopeDto> for PluginSecretScope {
    fn from(scope: PluginSecretScopeDto) -> Self {
        match scope {
            PluginSecretScopeDto::Device => Self::Device,
            PluginSecretScopeDto::Vault => Self::Vault,
        }
    }
}

/// Serializable plugin metadata DTO returned by `list_plugins` and policy mutations.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDescriptorDto {
    /// True when the plugin is currently active under user preference and trust policy.
    pub active: bool,
    /// Declared desktop host-privileged permissions currently approved under hash-pinned policy.
    pub approved_host_permissions: Vec<&'static str>,
    /// Declared `.nom` Top-Level Block Web Component handlers (`STRAT-PLUGIN 0.5.0`).
    pub block_handlers: Vec<BlockHandlerSpec>,
    /// Source code auditability (`declarative_data`, `inspectable_script`, `mixed_script_and_opaque_wasm`, `opaque_binary`).
    pub code_auditability: &'static str,
    /// Declared settings sections and storage buckets.
    pub config_sections: Vec<ConfigSectionSpec>,
    /// Non-crashing validation diagnostics for any malformed packaged `view_file` entries.
    pub declarative_view_diagnostics: Vec<DeclarativeViewDiagnostic>,
    /// Validated zero-code declarative `.nom` views ready for host rendering.
    pub declarative_views: Vec<DeclarativeViewSpec>,
    /// Plugin description from `plugin.nom`.
    pub description: String,
    /// True when this plugin was loaded from an explicit desktop `--dev-plugin` directory.
    pub dev_mode: bool,
    /// True when an in-memory per-session dev trust override is active for this dev plugin.
    pub dev_trust_active: bool,
    /// Persisted user enablement preference (`true` for mandatory Core plugins).
    pub enabled: bool,
    /// Declared `.nom` root Entity Web Component handlers (`STRAT-PLUGIN 0.3.0`).
    pub entity_handlers: Vec<EntityHandlerSpec>,
    /// Runtime execution model (`core_integrated`, `declarative_only`, `isolated_iframe_context`, `wasm_sandbox`).
    pub execution_model: &'static str,
    /// Declared file handlers.
    pub file_handlers: Vec<FileHandlerSpec>,
    /// Core-only Global Store domains readable by this plugin.
    pub global_read_domains: Vec<String>,
    /// Core-only Global Store domains writable by this plugin.
    pub global_write_domains: Vec<String>,
    /// Desktop host-privileged permissions declared by `plugin.nom` (`system_fs:*`, `os:launch`).
    pub host_permissions_declared: Vec<&'static str>,
    /// Stable lowercase plugin identifier.
    pub id: String,
    /// Technical runtime isolation (`data_model_only`, `iframe_sandbox`, `none`, `wasm_sandbox`).
    pub isolation_level: &'static str,
    /// Declared external URL and local path link handlers.
    pub link_handlers: Vec<LinkHandlerSpec>,
    /// Declared `requires` plugin identifiers that are currently missing or inactive.
    pub missing_dependencies: Vec<String>,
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
    /// Canonical plugin identifiers declared in `plugin.requires`.
    pub requires: Vec<String>,
    /// Risk category identifier (`declarative_only`, `inspectable_script`, `isolated_ui_context`, `isolated_ui_and_opaque_wasm`, `opaque_wasm`, `host_access`, or `opaque_wasm_and_host_access`).
    pub risk_category: String,
    /// Sentence-case UI badge label (`Low`, `Medium`, `Medium (Sandboxed UI)`, `High (WASM)`, `High (Sandboxed UI + WASM)`, `High (Host access)`, or `High (WASM + host)`).
    pub risk_label: String,
    /// Lowercase risk level identifier (`low`, `medium`, or `high`).
    pub risk_level: &'static str,
    /// Declared `STRAT-RULESET 0.5.0` `.nom` files bundled with this plugin.
    pub rulesets: Vec<RulesetDeclSpec>,
    /// Operational lifecycle status (`active`, `active_without_wasm`, `disabled`, `disabled_by_dependency`, `disabled_by_external_policy`, `disabled_by_wasm`, or `pending_wasm_approval`).
    pub status: &'static str,
    /// Optional declarative sync rules.
    pub sync: Option<SyncRuleSpec>,
    /// Declared WASM thumbnail providers (`STRAT-PLUGIN`).
    pub thumbnail_providers: Vec<ThumbnailProviderSpec>,
    /// User trust requirement (`built_in_trusted`, `explicit_user_trust`, `explicit_wasm_opt_in`, `minimal_data_only`).
    pub trust_requirement: &'static str,
    /// Optional vanilla Web Component UI metadata.
    pub ui: Option<UiSpec>,
    /// Declared App Shell UI slot contributions.
    pub ui_slots: Vec<UiSlotSpec>,
    /// Core-only starter vault seed `.nom` declarations (`STRAT-PLUGIN 0.3.0`).
    pub vault_seeds: Vec<VaultSeedSpec>,
    /// Semantic version string.
    pub version: String,
    /// Declared zero-code `.nom` view file references from `plugin.nom`.
    pub views: Vec<ViewDeclSpec>,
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
            approved_host_permissions: descriptor
                .approved_host_permissions
                .into_iter()
                .map(PluginPermission::as_str)
                .collect(),
            block_handlers: descriptor.block_handlers,
            code_auditability: descriptor.code_auditability.as_str(),
            config_sections: descriptor.config_sections,
            declarative_view_diagnostics: descriptor.declarative_view_diagnostics,
            declarative_views: descriptor.declarative_views,
            description: descriptor.description,
            dev_mode: descriptor.dev_mode,
            dev_trust_active: descriptor.dev_trust_active,
            enabled: descriptor.enabled,
            entity_handlers: descriptor.entity_handlers,
            execution_model: descriptor.execution_model.as_str(),
            file_handlers: descriptor.file_handlers,
            global_read_domains: descriptor.global_read_domains,
            global_write_domains: descriptor.global_write_domains,
            host_permissions_declared: descriptor
                .host_permissions_declared
                .into_iter()
                .map(PluginPermission::as_str)
                .collect(),
            id: descriptor.id,
            isolation_level: descriptor.isolation_level.as_str(),
            link_handlers: descriptor.link_handlers,
            missing_dependencies: descriptor.missing_dependencies,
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
            requires: descriptor.requires,
            risk_category: descriptor.risk_category,
            risk_label: descriptor.risk_label,
            risk_level: descriptor.risk_level.as_str(),
            rulesets: descriptor.rulesets,
            status: descriptor.status.as_str(),
            sync: descriptor.sync,
            thumbnail_providers: descriptor.thumbnail_providers,
            trust_requirement: descriptor.trust_requirement.as_str(),
            ui: descriptor.ui,
            ui_slots: descriptor.ui_slots,
            vault_seeds: descriptor.vault_seeds,
            version: descriptor.version,
            views: descriptor.views,
            wasm_approved: descriptor.wasm_approved,
            wasm_artifact_available: descriptor.wasm_artifact_available,
            wasm_commands: descriptor.wasm_commands,
            wasm_declared: descriptor.wasm_declared,
            wasm_enabled: descriptor.wasm_enabled,
            wasm_mode: descriptor.wasm_mode.as_str(),
        }
    }
}
