// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Risk classification, trust policy, and WASM sandbox resource limits.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::manifest::types::{PluginManifest, PluginOrigin, PluginPermission, WasmMode};

/// Default maximum cumulative file slice bytes read via `stratomicon_host` per WASM call (32 MiB).
pub const DEFAULT_WASM_MAX_FILE_READ_BYTES: usize = 32 * 1024 * 1024;

/// Default deterministic instruction fuel budget per WASM call.
pub const DEFAULT_WASM_MAX_FUEL: u64 = 5_000_000;

/// Default maximum input payload passed into a WASM invocation (8 MiB).
pub const DEFAULT_WASM_MAX_INPUT_BYTES: usize = 8 * 1024 * 1024;

/// Default maximum guest linear memory allocation (16 MiB).
pub const DEFAULT_WASM_MAX_MEMORY_BYTES: usize = 16 * 1024 * 1024;

/// Default maximum `.wasm` module binary size loaded into the interpreter (8 MiB).
pub const DEFAULT_WASM_MAX_MODULE_BYTES: usize = 8 * 1024 * 1024;

/// Default maximum output payload read back from a WASM invocation (1 MiB).
pub const DEFAULT_WASM_MAX_OUTPUT_BYTES: usize = 1024 * 1024;

/// Complete runtime activation and WASM access outcome for a plugin under [`PluginTrustPolicy`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PluginLifecycleState {
    /// True when the plugin is currently active and permitted to handle files, UI, assets, and permissions.
    pub active: bool,
    /// Persisted user enablement preference (`true` for mandatory Core plugins).
    pub enabled: bool,
    /// Overall operational status for display and transport contracts.
    pub status: PluginStatus,
    /// Detailed WASM execution access state when the plugin is active.
    pub wasm_access: WasmAccessState,
}

/// Operational lifecycle status of a loaded plugin under the active trust policy.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginStatus {
    /// Plugin is active with all declared capabilities enabled.
    Active,
    /// Declarative and UI features are active, while optional WASM is disabled or not yet built.
    ActiveWithoutWasm,
    /// Plugin was explicitly disabled by user preference.
    Disabled,
    /// External plugin is inactive because external plugins are disabled globally.
    DisabledByExternalPolicy,
    /// Plugin requires WASM and was automatically disabled because WASM is off or unavailable.
    DisabledByWasm,
    /// External plugin declares WASM and requires explicit approval before WASM execution.
    PendingWasmApproval,
}

impl PluginStatus {
    /// Returns the canonical lowercase status identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::ActiveWithoutWasm => "active_without_wasm",
            Self::Disabled => "disabled",
            Self::DisabledByExternalPolicy => "disabled_by_external_policy",
            Self::DisabledByWasm => "disabled_by_wasm",
            Self::PendingWasmApproval => "pending_wasm_approval",
        }
    }
}

/// Trust policy controlling external plugins, per-plugin enablement, global WASM execution,
/// external WASM opt-in approvals, hash-pinned desktop host-permission approvals, and sandbox caps.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginTrustPolicy {
    allow_external_plugins: bool,
    approved_external_wasm: BTreeSet<String>,
    approved_host_permissions: BTreeMap<String, BTreeSet<PluginPermission>>,
    disabled_plugins: BTreeSet<String>,
    global_wasm_enabled: bool,
    sandbox_limits: WasmSandboxLimits,
}

impl PluginTrustPolicy {
    /// Creates a trust policy with default sandbox limits, external plugins disabled,
    /// global WASM enabled, and zero disabled plugins or approvals.
    #[must_use]
    pub fn new() -> Self {
        Self {
            allow_external_plugins: false,
            approved_external_wasm: BTreeSet::new(),
            approved_host_permissions: BTreeMap::new(),
            disabled_plugins: BTreeSet::new(),
            global_wasm_enabled: true,
            sandbox_limits: WasmSandboxLimits::default(),
        }
    }

    /// Returns true when external plugins are allowed to activate.
    #[must_use]
    pub const fn allow_external_plugins(&self) -> bool {
        self.allow_external_plugins
    }

    /// Grants explicit WASM execution approval for an external plugin identifier.
    pub fn approve_external_wasm(&mut self, plugin_id: &str) {
        self.approved_external_wasm.insert(plugin_id.to_owned());
    }

    /// Returns a deterministically sorted list of external plugin IDs approved for WASM execution.
    #[must_use]
    pub fn approved_external_wasm_ids(&self) -> Vec<String> {
        self.approved_external_wasm.iter().cloned().collect()
    }

    /// Returns the sorted list of explicitly approved desktop host permissions for `plugin_id`.
    #[must_use]
    pub fn approved_host_permissions_for(&self, plugin_id: &str) -> Vec<PluginPermission> {
        self.approved_host_permissions
            .get(plugin_id)
            .map_or_else(Vec::new, |set| set.iter().copied().collect())
    }

    /// Returns the complete map of explicitly approved desktop host permissions per plugin ID.
    #[must_use]
    pub const fn approved_host_permissions_map(
        &self,
    ) -> &BTreeMap<String, BTreeSet<PluginPermission>> {
        &self.approved_host_permissions
    }

    /// Returns a deterministically sorted list of explicitly disabled plugin IDs.
    #[must_use]
    pub fn disabled_plugin_ids(&self) -> Vec<String> {
        self.disabled_plugins.iter().cloned().collect()
    }

    /// Evaluates full runtime activation, enablement, status, and WASM access for a plugin.
    #[must_use]
    pub fn evaluate_lifecycle(
        &self,
        plugin_id: &str,
        origin: PluginOrigin,
        required: bool,
        wasm_mode: WasmMode,
        has_wasm_permission: bool,
        wasm_artifact_available: bool,
    ) -> PluginLifecycleState {
        let enabled = self.is_plugin_enabled(plugin_id, required);
        let wasm_access = self.evaluate_wasm_access(
            plugin_id,
            origin,
            wasm_mode != WasmMode::None,
            has_wasm_permission,
            wasm_artifact_available,
        );
        if !enabled {
            return PluginLifecycleState {
                active: false,
                enabled: false,
                status: PluginStatus::Disabled,
                wasm_access,
            };
        }
        if origin == PluginOrigin::External && !self.allow_external_plugins {
            return PluginLifecycleState {
                active: false,
                enabled: true,
                status: PluginStatus::DisabledByExternalPolicy,
                wasm_access,
            };
        }
        let (active, status) = match wasm_mode {
            WasmMode::None => (true, PluginStatus::Active),
            WasmMode::Optional => (true, wasm_access.to_plugin_status()),
            WasmMode::Required => match wasm_access {
                WasmAccessState::Allowed => (true, PluginStatus::Active),
                WasmAccessState::PendingApproval => (false, PluginStatus::PendingWasmApproval),
                WasmAccessState::ArtifactMissing
                | WasmAccessState::DisabledGlobally
                | WasmAccessState::MissingPermission
                | WasmAccessState::NotDeclared => (false, PluginStatus::DisabledByWasm),
            },
        };
        PluginLifecycleState {
            active,
            enabled: true,
            status,
            wasm_access,
        }
    }

    /// Evaluates whether a plugin may execute its WASM module under current policy and artifact state.
    #[must_use]
    pub fn evaluate_wasm_access(
        &self,
        plugin_id: &str,
        origin: PluginOrigin,
        has_wasm_declaration: bool,
        has_wasm_permission: bool,
        wasm_artifact_available: bool,
    ) -> WasmAccessState {
        if !has_wasm_declaration {
            return WasmAccessState::NotDeclared;
        }
        if !self.global_wasm_enabled {
            return WasmAccessState::DisabledGlobally;
        }
        if !has_wasm_permission {
            return WasmAccessState::MissingPermission;
        }
        if origin == PluginOrigin::External && !self.approved_external_wasm.contains(plugin_id) {
            return WasmAccessState::PendingApproval;
        }
        if !wasm_artifact_available {
            return WasmAccessState::ArtifactMissing;
        }
        WasmAccessState::Allowed
    }

    /// Returns true when global WASM execution is enabled.
    #[must_use]
    pub const fn global_wasm_enabled(&self) -> bool {
        self.global_wasm_enabled
    }

    /// Returns true when an external plugin ID has explicit WASM execution approval.
    #[must_use]
    pub fn is_external_wasm_approved(&self, plugin_id: &str) -> bool {
        self.approved_external_wasm.contains(plugin_id)
    }

    /// Returns true when `plugin_id` has explicit approval for desktop host `permission`.
    #[must_use]
    pub fn is_host_permission_approved(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> bool {
        if !permission.is_host_privileged() {
            return true;
        }
        self.approved_host_permissions
            .get(plugin_id)
            .is_some_and(|set| set.contains(&permission))
    }

    /// Returns true when `plugin_id` is enabled (required plugins are always enabled).
    #[must_use]
    pub fn is_plugin_enabled(&self, plugin_id: &str, required: bool) -> bool {
        required || !self.disabled_plugins.contains(plugin_id)
    }

    /// Replaces the set of external plugin IDs approved for WASM execution.
    pub fn replace_approved_external_wasm<I, S>(&mut self, plugin_ids: I)
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.approved_external_wasm.clear();
        for plugin_id in plugin_ids {
            self.approved_external_wasm.insert(plugin_id.into());
        }
    }

    /// Replaces all per-plugin desktop host-permission approvals atomically.
    pub fn replace_approved_host_permissions(
        &mut self,
        approvals: BTreeMap<String, BTreeSet<PluginPermission>>,
    ) {
        self.approved_host_permissions.clear();
        for (plugin_id, permissions) in approvals {
            let filtered = normalize_approved_host_permissions(permissions);
            if !filtered.is_empty() {
                self.approved_host_permissions.insert(plugin_id, filtered);
            }
        }
    }

    /// Replaces the set of explicitly disabled plugin IDs.
    pub fn replace_disabled_plugins<I, S>(&mut self, plugin_ids: I)
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.disabled_plugins.clear();
        for plugin_id in plugin_ids {
            self.disabled_plugins.insert(plugin_id.into());
        }
    }

    /// Revokes explicit WASM execution approval for an external plugin identifier.
    pub fn revoke_external_wasm(&mut self, plugin_id: &str) {
        self.approved_external_wasm.remove(plugin_id);
    }

    /// Revokes all desktop host-permission approvals for `plugin_id`.
    pub fn revoke_host_permissions(&mut self, plugin_id: &str) {
        self.approved_host_permissions.remove(plugin_id);
    }

    /// Returns the active sandbox resource limits applied to every WASM invocation.
    #[must_use]
    pub const fn sandbox_limits(&self) -> &WasmSandboxLimits {
        &self.sandbox_limits
    }

    /// Enables or disables external plugin activation globally.
    pub fn set_allow_external_plugins(&mut self, allowed: bool) {
        self.allow_external_plugins = allowed;
    }

    /// Enables or disables WASM execution globally (including for Core plugins).
    pub fn set_global_wasm_enabled(&mut self, enabled: bool) {
        self.global_wasm_enabled = enabled;
    }

    /// Replaces the explicitly approved desktop host permissions for `plugin_id`.
    ///
    /// Only desktop host-privileged permissions (`system_fs:*`, `os:launch`) are retained.
    /// Manifest-aware `system_fs:write -> system_fs:read` implication is enforced by
    /// `PluginRegistry::set_host_permissions_approval` only when the plugin declares
    /// `system_fs:read`. Passing an empty slice revokes all desktop host permissions for `plugin_id`.
    pub fn set_host_permissions(&mut self, plugin_id: &str, permissions: &[PluginPermission]) {
        let normalized = normalize_approved_host_permissions(permissions.iter().copied());
        if normalized.is_empty() {
            self.approved_host_permissions.remove(plugin_id);
        } else {
            self.approved_host_permissions
                .insert(plugin_id.to_owned(), normalized);
        }
    }

    /// Records whether `plugin_id` is enabled or disabled by user preference.
    pub fn set_plugin_enabled(&mut self, plugin_id: &str, enabled: bool) {
        if enabled {
            self.disabled_plugins.remove(plugin_id);
        } else {
            self.disabled_plugins.insert(plugin_id.to_owned());
        }
    }

    /// Replaces the active WASM sandbox resource limits.
    pub fn set_sandbox_limits(&mut self, limits: WasmSandboxLimits) {
        self.sandbox_limits = limits;
    }
}

impl Default for PluginTrustPolicy {
    fn default() -> Self {
        Self::new()
    }
}

/// Automatic risk classification derived from a plugin's declared execution surface.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    /// Declarative manifest rules and schemas only (`DeclarativeOnly`).
    Low,
    /// Contains inspectable plain-text vanilla JS/CSS UI code (`InspectableScript`).
    Medium,
    /// Contains a compiled opaque `.wasm` binary requiring stricter sandboxing (`OpaqueWasm`).
    High,
}

impl RiskLevel {
    /// Returns the canonical lowercase risk level identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }

    /// Returns the architectural risk category identifier.
    #[must_use]
    pub const fn category(self) -> &'static str {
        match self {
            Self::Low => "declarative_only",
            Self::Medium => "inspectable_script",
            Self::High => "opaque_wasm",
        }
    }

    /// Returns a concise Sentence-case UI badge label.
    #[must_use]
    pub const fn display_label(self) -> &'static str {
        match self {
            Self::Low => "Low",
            Self::Medium => "Medium",
            Self::High => "High (WASM)",
        }
    }
}

/// Detailed policy evaluation result for a plugin's WASM module.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WasmAccessState {
    /// WASM execution is permitted and the module artifact is present.
    Allowed,
    /// Policy permits execution, but the `.wasm` binary is missing on disk.
    ArtifactMissing,
    /// Global policy flag disabled WASM execution.
    DisabledGlobally,
    /// Manifest declared a WASM module without requesting `wasm:execute` permission.
    MissingPermission,
    /// Manifest does not declare a WASM module.
    NotDeclared,
    /// External plugin requires explicit user opt-in before WASM may execute.
    PendingApproval,
}

impl WasmAccessState {
    /// Returns true only when WASM can actually execute right now.
    #[must_use]
    pub const fn is_executable(self) -> bool {
        matches!(self, Self::Allowed)
    }

    /// Maps this WASM access state to the plugin's overall [`PluginStatus`].
    #[must_use]
    pub const fn to_plugin_status(self) -> PluginStatus {
        match self {
            Self::Allowed | Self::NotDeclared => PluginStatus::Active,
            Self::ArtifactMissing | Self::DisabledGlobally | Self::MissingPermission => {
                PluginStatus::ActiveWithoutWasm
            }
            Self::PendingApproval => PluginStatus::PendingWasmApproval,
        }
    }
}

/// Hard resource caps enforced on every sandboxed WASM execution.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WasmSandboxLimits {
    /// Maximum cumulative bytes a guest may read via `stratomicon_host::read_file_slice` per call.
    pub max_file_read_bytes: usize,
    /// Maximum instruction fuel budget per call (prevents infinite loops).
    pub max_fuel: u64,
    /// Maximum serialized input payload size passed to the guest.
    pub max_input_bytes: usize,
    /// Maximum linear memory size permitted for the guest instance.
    pub max_memory_bytes: usize,
    /// Maximum `.wasm` binary size accepted for compilation.
    pub max_module_bytes: usize,
    /// Maximum serialized output payload size read from the guest.
    pub max_output_bytes: usize,
}

impl Default for WasmSandboxLimits {
    fn default() -> Self {
        Self {
            max_file_read_bytes: DEFAULT_WASM_MAX_FILE_READ_BYTES,
            max_fuel: DEFAULT_WASM_MAX_FUEL,
            max_input_bytes: DEFAULT_WASM_MAX_INPUT_BYTES,
            max_memory_bytes: DEFAULT_WASM_MAX_MEMORY_BYTES,
            max_module_bytes: DEFAULT_WASM_MAX_MODULE_BYTES,
            max_output_bytes: DEFAULT_WASM_MAX_OUTPUT_BYTES,
        }
    }
}

/// Automatically classifies a plugin manifest into [`RiskLevel`] based on its content.
#[must_use]
pub fn classify_risk(manifest: &PluginManifest) -> RiskLevel {
    classify_risk_metadata(manifest).0
}

/// Classifies a plugin manifest into `(RiskLevel, risk_category, risk_label)`.
#[must_use]
pub fn classify_risk_metadata(
    manifest: &PluginManifest,
) -> (RiskLevel, &'static str, &'static str) {
    let has_wasm = manifest.wasm.is_some();
    let has_host_access = manifest
        .permissions
        .iter()
        .any(|permission| permission.is_host_privileged());
    if has_wasm && has_host_access {
        (
            RiskLevel::High,
            "opaque_wasm_and_host_access",
            "High (WASM + host)",
        )
    } else if has_wasm {
        (RiskLevel::High, "opaque_wasm", "High (WASM)")
    } else if has_host_access {
        (RiskLevel::High, "host_access", "High (Host access)")
    } else if manifest.ui.is_some()
        || !manifest.ui_slots.is_empty()
        || !manifest.entity_handlers.is_empty()
        || !manifest.block_handlers.is_empty()
    {
        (RiskLevel::Medium, "inspectable_script", "Medium")
    } else {
        (RiskLevel::Low, "declarative_only", "Low")
    }
}

/// Filters candidate permissions to desktop host-privileged tokens (`system_fs:*`, `os:launch`).
fn normalize_approved_host_permissions<I>(permissions: I) -> BTreeSet<PluginPermission>
where
    I: IntoIterator<Item = PluginPermission>,
{
    let mut normalized = BTreeSet::new();
    for permission in permissions {
        if permission.is_host_privileged() {
            normalized.insert(permission);
        }
    }
    normalized
}

#[cfg(test)]
mod tests {
    use crate::manifest::parse_plugin_manifest;

    use super::*;

    #[test]
    fn risk_classification_distinguishes_declarative_script_and_opaque_wasm() {
        let low_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 1dEcLaR123 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id declarative
    name "Declarative"
    version 0.1.0
    origin external

    ruleset_file rs-1 2026-12-06T00:00:00Z {
        path "rulesets/declarative.nom"
    }
}
"#,
        )
        .expect("declarative manifest must parse");
        assert_eq!(classify_risk(&low_manifest), RiskLevel::Low);
        assert_eq!(RiskLevel::Low.category(), "declarative_only");
        assert_eq!(RiskLevel::Low.display_label(), "Low");

        let medium_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 2sCrIpT456 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id script-ui
    name "Script UI"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/view.js"
        tag_name stratomicon-script-ui
    }
}
"#,
        )
        .expect("UI manifest must parse");
        assert_eq!(classify_risk(&medium_manifest), RiskLevel::Medium);
        assert_eq!(RiskLevel::Medium.category(), "inspectable_script");
        assert_eq!(RiskLevel::Medium.display_label(), "Medium");

        let high_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 3wAsMpL789 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id wasm-plugin
    name "WASM plugin"
    version 0.1.0
    origin external

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "module.wasm"
        mode optional
    }
}
"#,
        )
        .expect("WASM manifest must parse");
        assert_eq!(classify_risk(&high_manifest), RiskLevel::High);
        assert_eq!(RiskLevel::High.category(), "opaque_wasm");
        assert_eq!(RiskLevel::High.display_label(), "High (WASM)");
    }

    #[test]
    fn trust_policy_allows_core_blocks_unapproved_external_and_supports_global_disable() {
        let mut policy = PluginTrustPolicy::new();

        assert_eq!(
            policy.evaluate_wasm_access("pdf", PluginOrigin::Core, true, true, true),
            WasmAccessState::Allowed
        );
        assert_eq!(
            policy.evaluate_wasm_access("pdf", PluginOrigin::Core, true, true, false),
            WasmAccessState::ArtifactMissing
        );
        assert_eq!(
            policy.evaluate_wasm_access("tiertask", PluginOrigin::External, true, true, true),
            WasmAccessState::PendingApproval
        );
        assert_eq!(
            WasmAccessState::PendingApproval.to_plugin_status(),
            PluginStatus::PendingWasmApproval
        );

        policy.approve_external_wasm("tiertask");
        assert!(policy.is_external_wasm_approved("tiertask"));
        assert_eq!(
            policy.evaluate_wasm_access("tiertask", PluginOrigin::External, true, true, true),
            WasmAccessState::Allowed
        );

        policy.set_global_wasm_enabled(false);
        assert_eq!(
            policy.evaluate_wasm_access("pdf", PluginOrigin::Core, true, true, true),
            WasmAccessState::DisabledGlobally
        );
        assert_eq!(
            policy.evaluate_wasm_access("tiertask", PluginOrigin::External, true, true, true),
            WasmAccessState::DisabledGlobally
        );
        assert_eq!(
            WasmAccessState::DisabledGlobally.to_plugin_status(),
            PluginStatus::ActiveWithoutWasm
        );

        policy.set_global_wasm_enabled(true);
        policy.revoke_external_wasm("tiertask");
        assert_eq!(
            policy.evaluate_wasm_access("tiertask", PluginOrigin::External, true, true, true),
            WasmAccessState::PendingApproval
        );
    }

    #[test]
    fn desktop_host_permissions_classify_high_risk_and_require_explicit_approval() {
        let host_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 4fIlEsEx01 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id stratomicon-files
    name "Stratomicon files"
    version 0.1.0
    origin external
    permissions config:read config:write system_fs:read system_fs:write system_fs:trash os:launch

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/stratomicon-files.js"
    }
}
"#,
        )
        .expect("host-access manifest must parse");
        assert_eq!(
            classify_risk_metadata(&host_manifest),
            (RiskLevel::High, "host_access", "High (Host access)")
        );

        let mut policy = PluginTrustPolicy::new();
        policy.set_allow_external_plugins(true);
        assert!(
            !policy
                .is_host_permission_approved("stratomicon-files", PluginPermission::SystemFsRead),
            "enabling external plugins must never auto-approve system_fs permissions"
        );
        assert!(
            !policy.is_host_permission_approved("stratomicon-files", PluginPermission::OsLaunch),
            "enabling external plugins must never auto-approve os:launch"
        );

        policy.set_host_permissions("stratomicon-files", &[PluginPermission::SystemFsWrite]);
        assert!(policy
            .is_host_permission_approved("stratomicon-files", PluginPermission::SystemFsWrite));
        assert!(
            !policy
                .is_host_permission_approved("stratomicon-files", PluginPermission::SystemFsRead),
            "trust policy must not synthesize undeclared system_fs:read without manifest context"
        );
        assert!(!policy
            .is_host_permission_approved("stratomicon-files", PluginPermission::SystemFsTrash));

        policy.revoke_host_permissions("stratomicon-files");
        assert!(policy
            .approved_host_permissions_for("stratomicon-files")
            .is_empty());

        let combined_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 4cOmBiNe01 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id combined-risk
    name "Combined risk"
    version 0.1.0
    origin external
    permissions system_fs:read wasm:execute

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "combined.wasm"
        mode optional
    }
}
"#,
        )
        .expect("combined manifest must parse");
        assert_eq!(
            classify_risk_metadata(&combined_manifest),
            (
                RiskLevel::High,
                "opaque_wasm_and_host_access",
                "High (WASM + host)"
            )
        );
    }
}
