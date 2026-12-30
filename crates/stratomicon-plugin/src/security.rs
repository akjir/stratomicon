// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Risk classification, execution/isolation trust profile, trust policy, and WASM sandbox limits.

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

/// Maximum cumulative file slice bytes read per WASM thumbnail invocation (32 MiB).
pub const THUMBNAIL_WASM_MAX_FILE_READ_BYTES: usize = 32 * 1024 * 1024;

/// Deterministic instruction fuel budget per WASM thumbnail invocation.
pub const THUMBNAIL_WASM_MAX_FUEL: u64 = 25_000_000;

/// Maximum serialized JSON request payload passed to a WASM thumbnail invocation (64 KiB).
pub const THUMBNAIL_WASM_MAX_INPUT_BYTES: usize = 64 * 1024;

/// Maximum guest linear memory permitted during a WASM thumbnail invocation (32 MiB).
pub const THUMBNAIL_WASM_MAX_MEMORY_BYTES: usize = 32 * 1024 * 1024;

/// Maximum serialized JSON output returned by a WASM thumbnail invocation (6 MiB for Base64 PNG/RGBA).
pub const THUMBNAIL_WASM_MAX_OUTPUT_BYTES: usize = 6 * 1024 * 1024;

/// Source code auditability classification, intentionally separate from technical runtime isolation.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginCodeAuditability {
    /// Declarative `.nom` rulesets, schemas, or metadata only (no executable code).
    DeclarativeData,
    /// Plain-text vanilla JS/CSS source code inspectable prior to activation.
    InspectableScript,
    /// Combines plain-text JS/CSS UI scripts with a compiled opaque `.wasm` binary.
    MixedScriptAndOpaqueWasm,
    /// Compiled opaque `.wasm` binary that cannot be directly audited as plain text.
    OpaqueBinary,
}

impl PluginCodeAuditability {
    /// Returns the canonical lowercase auditability identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DeclarativeData => "declarative_data",
            Self::InspectableScript => "inspectable_script",
            Self::MixedScriptAndOpaqueWasm => "mixed_script_and_opaque_wasm",
            Self::OpaqueBinary => "opaque_binary",
        }
    }

    /// Returns a concise Sentence-case UI label.
    #[must_use]
    pub const fn display_label(self) -> &'static str {
        match self {
            Self::DeclarativeData => "Declarative data",
            Self::InspectableScript => "Plain-text script",
            Self::MixedScriptAndOpaqueWasm => "Plain-text UI + opaque WASM",
            Self::OpaqueBinary => "Opaque WASM binary",
        }
    }
}

/// Execution model describing how a plugin's declarations or code execute in the host runtime.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginExecutionModel {
    /// Verified first-party Core plugin integrated directly into the application shell.
    CoreIntegrated,
    /// Purely declarative rulesets, schemas, views, or configuration policies with no executable code.
    DeclarativeOnly,
    /// External JavaScript/CSS UI code executed inside a sandboxed `<iframe>` (opaque origin,
    /// strict CSP, no `allow-same-origin`) over permission-checked `plugin-bridge/1` RPC, with or
    /// without an additional WASM module.
    IsolatedIframeContext,
    /// External compiled WebAssembly module executed inside the controlled `wasmi` sandbox
    /// without external JavaScript UI code.
    WasmSandbox,
}

impl PluginExecutionModel {
    /// Returns the canonical lowercase execution model identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CoreIntegrated => "core_integrated",
            Self::DeclarativeOnly => "declarative_only",
            Self::IsolatedIframeContext => "isolated_iframe_context",
            Self::WasmSandbox => "wasm_sandbox",
        }
    }

    /// Returns a concise Sentence-case UI label.
    #[must_use]
    pub const fn display_label(self) -> &'static str {
        match self {
            Self::CoreIntegrated => "Core integrated",
            Self::DeclarativeOnly => "Declarative only",
            Self::IsolatedIframeContext => "Isolated iframe context",
            Self::WasmSandbox => "WASM sandbox",
        }
    }
}

/// Technical runtime isolation boundary actually enforced for a plugin's execution model.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginIsolationLevel {
    /// Isolated by the declarative data model (no executable script or binary code runs).
    DataModelOnly,
    /// Browser/WebView realm isolation via `<iframe sandbox="allow-scripts">` (opaque origin,
    /// strict CSP, no host DOM or Tauri IPC) with host-enforced `plugin-bridge/1` RPC through
    /// `ScopedPluginTransport`.
    IframeSandbox,
    /// No sandbox boundary: verified Core plugin integrated directly as part of the application.
    None,
    /// High technical isolation inside a memory- and fuel-bounded WASM sandbox with controlled host imports.
    WasmSandbox,
}

impl PluginIsolationLevel {
    /// Returns the canonical lowercase isolation level identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DataModelOnly => "data_model_only",
            Self::IframeSandbox => "iframe_sandbox",
            Self::None => "none",
            Self::WasmSandbox => "wasm_sandbox",
        }
    }

    /// Returns a concise Sentence-case UI label.
    #[must_use]
    pub const fn display_label(self) -> &'static str {
        match self {
            Self::DataModelOnly => "Data model (No executable code)",
            Self::IframeSandbox => "Medium (Sandboxed iframe + RPC)",
            Self::None => "None (Built-in core)",
            Self::WasmSandbox => "High (WASM sandbox)",
        }
    }
}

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
    /// Plugin is inactive because one or more declared `requires` dependencies are missing or inactive.
    DisabledByDependency,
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
            Self::DisabledByDependency => "disabled_by_dependency",
            Self::DisabledByExternalPolicy => "disabled_by_external_policy",
            Self::DisabledByWasm => "disabled_by_wasm",
            Self::PendingWasmApproval => "pending_wasm_approval",
        }
    }
}

/// Provenance channel through which a plugin package was loaded.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PluginLoadMode {
    /// Explicit desktop `--dev-plugin` checkout activated independently of vault external policy.
    Dev,
    /// Standard Core or vault external package discovery.
    Standard,
}

/// Input parameters describing one registered plugin during lifecycle policy evaluation.
#[derive(Clone, Copy, Debug)]
pub(crate) struct PluginLifecycleInput<'a> {
    pub(crate) has_wasm_permission: bool,
    pub(crate) load_mode: PluginLoadMode,
    pub(crate) origin: PluginOrigin,
    pub(crate) plugin_id: &'a str,
    pub(crate) required: bool,
    pub(crate) wasm_artifact_available: bool,
    pub(crate) wasm_mode: WasmMode,
}

/// Trust policy controlling external plugins, per-plugin enablement, global WASM execution,
/// external WASM opt-in approvals, hash-pinned desktop host-permission approvals, and sandbox caps.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginTrustPolicy {
    allow_external_plugins: bool,
    approved_external_wasm: BTreeSet<String>,
    approved_host_permissions: BTreeMap<String, BTreeSet<PluginPermission>>,
    dev_trusted_plugins: BTreeSet<String>,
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
            dev_trusted_plugins: BTreeSet::new(),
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
        self.evaluate_lifecycle_for_mode(PluginLifecycleInput {
            has_wasm_permission,
            load_mode: PluginLoadMode::Standard,
            origin,
            plugin_id,
            required,
            wasm_artifact_available,
            wasm_mode,
        })
    }

    /// Evaluates full runtime activation, enablement, status, and WASM access for a plugin,
    /// allowing explicit desktop `--dev-plugin` loads ([`PluginLoadMode::Dev`]) to activate even
    /// while vault-wide `allow_external_plugins` is disabled.
    #[must_use]
    pub(crate) fn evaluate_lifecycle_for_mode(
        &self,
        input: PluginLifecycleInput<'_>,
    ) -> PluginLifecycleState {
        let enabled = self.is_plugin_enabled(input.plugin_id, input.required);
        let wasm_access = self.evaluate_wasm_access(
            input.plugin_id,
            input.origin,
            input.wasm_mode != WasmMode::None,
            input.has_wasm_permission,
            input.wasm_artifact_available,
        );
        if !enabled {
            return PluginLifecycleState {
                active: false,
                enabled: false,
                status: PluginStatus::Disabled,
                wasm_access,
            };
        }
        if input.origin == PluginOrigin::External
            && input.load_mode != PluginLoadMode::Dev
            && !self.allow_external_plugins
        {
            return PluginLifecycleState {
                active: false,
                enabled: true,
                status: PluginStatus::DisabledByExternalPolicy,
                wasm_access,
            };
        }
        let (active, status) = match input.wasm_mode {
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

    /// Returns true when `plugin_id` has an active in-memory per-session dev trust override.
    #[must_use]
    pub fn is_dev_trust_active(&self, plugin_id: &str) -> bool {
        self.dev_trusted_plugins.contains(plugin_id)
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

    /// Replaces the set of dev-mode plugin identifiers with active in-memory session trust overrides.
    pub fn replace_dev_trusted_plugins<I, S>(&mut self, plugin_ids: I)
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.dev_trusted_plugins.clear();
        for plugin_id in plugin_ids {
            self.dev_trusted_plugins.insert(plugin_id.into());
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

    /// Marks whether an in-memory per-session dev trust override is active for `plugin_id`.
    pub fn set_dev_trust_active(&mut self, plugin_id: &str, active: bool) {
        if active {
            self.dev_trusted_plugins.insert(plugin_id.to_owned());
        } else {
            self.dev_trusted_plugins.remove(plugin_id);
        }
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

/// Unified trust, execution, isolation, auditability, and risk profile derived from a plugin's
/// verified origin and manifest declarations.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PluginTrustProfile {
    /// Source code auditability classification (separate from runtime isolation).
    pub code_auditability: PluginCodeAuditability,
    /// Runtime execution model (`core_integrated`, `declarative_only`, `isolated_iframe_context`, `wasm_sandbox`).
    pub execution_model: PluginExecutionModel,
    /// Technical isolation boundary enforced at runtime.
    pub isolation_level: PluginIsolationLevel,
    /// Detailed risk category identifier.
    pub risk_category: &'static str,
    /// Sentence-case risk badge label.
    pub risk_label: &'static str,
    /// Automatic risk severity level (`low`, `medium`, or `high`).
    pub risk_level: RiskLevel,
    /// User trust and opt-in requirement.
    pub trust_requirement: PluginTrustRequirement,
}

/// User trust and explicit-consent requirement derived from verified origin and execution model.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginTrustRequirement {
    /// Verified first-party Core plugin bundled with Stratomicon (SHA-256 whitelisted).
    BuiltInTrusted,
    /// Requires explicit user trust decision because external UI code can exercise granted
    /// permissions or control its own panel UI, and/or because desktop host access is requested.
    ExplicitUserTrust,
    /// Requires explicit hash-pinned WASM opt-in approval before opaque binary execution.
    ExplicitWasmOptIn,
    /// Lowest trust footprint: purely declarative data and schemas with no executable code.
    MinimalDataOnly,
}

impl PluginTrustRequirement {
    /// Returns the canonical lowercase trust requirement identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BuiltInTrusted => "built_in_trusted",
            Self::ExplicitUserTrust => "explicit_user_trust",
            Self::ExplicitWasmOptIn => "explicit_wasm_opt_in",
            Self::MinimalDataOnly => "minimal_data_only",
        }
    }

    /// Returns a concise Sentence-case UI label.
    #[must_use]
    pub const fn display_label(self) -> &'static str {
        match self {
            Self::BuiltInTrusted => "Built-in (Verified core)",
            Self::ExplicitUserTrust => "Explicit user trust required",
            Self::ExplicitWasmOptIn => "Explicit WASM approval required",
            Self::MinimalDataOnly => "Minimal (Data only)",
        }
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

impl WasmSandboxLimits {
    /// Returns hardened resource bounds tailored for background `thumbnail_provider` invocations.
    #[must_use]
    pub const fn for_thumbnail() -> Self {
        Self {
            max_file_read_bytes: THUMBNAIL_WASM_MAX_FILE_READ_BYTES,
            max_fuel: THUMBNAIL_WASM_MAX_FUEL,
            max_input_bytes: THUMBNAIL_WASM_MAX_INPUT_BYTES,
            max_memory_bytes: THUMBNAIL_WASM_MAX_MEMORY_BYTES,
            max_module_bytes: DEFAULT_WASM_MAX_MODULE_BYTES,
            max_output_bytes: THUMBNAIL_WASM_MAX_OUTPUT_BYTES,
        }
    }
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

/// Automatically classifies a plugin manifest into [`RiskLevel`] based on its content and origin.
#[must_use]
pub fn classify_risk(manifest: &PluginManifest) -> RiskLevel {
    classify_risk_metadata(manifest).0
}

/// Classifies a plugin manifest into `(RiskLevel, risk_category, risk_label)`.
#[must_use]
pub fn classify_risk_metadata(
    manifest: &PluginManifest,
) -> (RiskLevel, &'static str, &'static str) {
    let profile = classify_trust_profile(manifest, manifest.origin);
    (
        profile.risk_level,
        profile.risk_category,
        profile.risk_label,
    )
}

/// Derives the complete [`PluginTrustProfile`] separating execution model, technical isolation,
/// code auditability, trust requirement, and risk metadata from `manifest` and verified `origin`.
#[must_use]
pub fn classify_trust_profile(
    manifest: &PluginManifest,
    origin: PluginOrigin,
) -> PluginTrustProfile {
    let has_ui_script = manifest.has_ui_script();
    let has_wasm = manifest.wasm.is_some();
    let has_host_access = manifest
        .permissions
        .iter()
        .any(|permission| permission.is_host_privileged());

    let code_auditability = match (has_ui_script, has_wasm) {
        (true, true) => PluginCodeAuditability::MixedScriptAndOpaqueWasm,
        (false, true) => PluginCodeAuditability::OpaqueBinary,
        (true, false) => PluginCodeAuditability::InspectableScript,
        (false, false) => PluginCodeAuditability::DeclarativeData,
    };

    let execution_model = match origin {
        PluginOrigin::Core => PluginExecutionModel::CoreIntegrated,
        PluginOrigin::External => {
            if has_ui_script {
                PluginExecutionModel::IsolatedIframeContext
            } else if has_wasm {
                PluginExecutionModel::WasmSandbox
            } else {
                PluginExecutionModel::DeclarativeOnly
            }
        }
    };

    let isolation_level = match execution_model {
        PluginExecutionModel::CoreIntegrated => PluginIsolationLevel::None,
        PluginExecutionModel::DeclarativeOnly => PluginIsolationLevel::DataModelOnly,
        PluginExecutionModel::IsolatedIframeContext => PluginIsolationLevel::IframeSandbox,
        PluginExecutionModel::WasmSandbox => PluginIsolationLevel::WasmSandbox,
    };

    let trust_requirement = match origin {
        PluginOrigin::Core => PluginTrustRequirement::BuiltInTrusted,
        PluginOrigin::External => {
            if has_ui_script || has_host_access {
                PluginTrustRequirement::ExplicitUserTrust
            } else if has_wasm {
                PluginTrustRequirement::ExplicitWasmOptIn
            } else {
                PluginTrustRequirement::MinimalDataOnly
            }
        }
    };

    let (risk_level, risk_category, risk_label) = if has_wasm && has_host_access {
        (
            RiskLevel::High,
            "opaque_wasm_and_host_access",
            "High (WASM + host)",
        )
    } else if has_host_access {
        (RiskLevel::High, "host_access", "High (Host access)")
    } else if origin == PluginOrigin::External && has_ui_script && has_wasm {
        (
            RiskLevel::High,
            "isolated_ui_and_opaque_wasm",
            "High (Sandboxed UI + WASM)",
        )
    } else if origin == PluginOrigin::External && has_ui_script {
        (
            RiskLevel::Medium,
            "isolated_ui_context",
            "Medium (Sandboxed UI)",
        )
    } else if has_wasm {
        (RiskLevel::High, "opaque_wasm", "High (WASM)")
    } else if has_ui_script {
        (RiskLevel::Medium, "inspectable_script", "Medium")
    } else {
        (RiskLevel::Low, "declarative_only", "Low")
    };

    PluginTrustProfile {
        code_auditability,
        execution_model,
        isolation_level,
        risk_category,
        risk_label,
        risk_level,
        trust_requirement,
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
    plugin_spec 0.5.0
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
        let low_profile = classify_trust_profile(&low_manifest, PluginOrigin::External);
        assert_eq!(
            low_profile.execution_model,
            PluginExecutionModel::DeclarativeOnly
        );
        assert_eq!(
            low_profile.isolation_level,
            PluginIsolationLevel::DataModelOnly
        );
        assert_eq!(
            low_profile.code_auditability,
            PluginCodeAuditability::DeclarativeData
        );
        assert_eq!(
            low_profile.trust_requirement,
            PluginTrustRequirement::MinimalDataOnly
        );

        let core_ui_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 2cOrEuI456 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id core-ui
    name "Core UI"
    version 0.1.0
    origin core

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/view.js"
        tag_name stratomicon-core-ui
    }
}
"#,
        )
        .expect("core UI manifest must parse");
        assert_eq!(classify_risk(&core_ui_manifest), RiskLevel::Medium);
        assert_eq!(RiskLevel::Medium.category(), "inspectable_script");
        assert_eq!(RiskLevel::Medium.display_label(), "Medium");
        let core_profile = classify_trust_profile(&core_ui_manifest, PluginOrigin::Core);
        assert_eq!(
            core_profile.execution_model,
            PluginExecutionModel::CoreIntegrated
        );
        assert_eq!(core_profile.isolation_level, PluginIsolationLevel::None);
        assert_eq!(
            core_profile.code_auditability,
            PluginCodeAuditability::InspectableScript
        );
        assert_eq!(
            core_profile.trust_requirement,
            PluginTrustRequirement::BuiltInTrusted
        );

        let external_ui_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 2sCrIpT456 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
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
        .expect("external UI manifest must parse");
        assert_eq!(
            classify_risk_metadata(&external_ui_manifest),
            (
                RiskLevel::Medium,
                "isolated_ui_context",
                "Medium (Sandboxed UI)"
            )
        );
        let external_ui_profile =
            classify_trust_profile(&external_ui_manifest, PluginOrigin::External);
        assert_eq!(
            external_ui_profile.execution_model,
            PluginExecutionModel::IsolatedIframeContext
        );
        assert_eq!(
            external_ui_profile.isolation_level,
            PluginIsolationLevel::IframeSandbox
        );
        assert_eq!(
            external_ui_profile.code_auditability,
            PluginCodeAuditability::InspectableScript
        );
        assert_eq!(
            external_ui_profile.trust_requirement,
            PluginTrustRequirement::ExplicitUserTrust
        );

        let high_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 3wAsMpL789 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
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
        let wasm_profile = classify_trust_profile(&high_manifest, PluginOrigin::External);
        assert_eq!(
            wasm_profile.execution_model,
            PluginExecutionModel::WasmSandbox
        );
        assert_eq!(
            wasm_profile.isolation_level,
            PluginIsolationLevel::WasmSandbox
        );
        assert_eq!(
            wasm_profile.code_auditability,
            PluginCodeAuditability::OpaqueBinary
        );
        assert_eq!(
            wasm_profile.trust_requirement,
            PluginTrustRequirement::ExplicitWasmOptIn
        );

        let combined_ui_wasm_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 3uIwAsM999 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id ui-and-wasm
    name "UI and WASM"
    version 0.1.0
    origin external
    permissions wasm:execute

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/panel.js"
    }

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "module.wasm"
        mode optional
    }
}
"#,
        )
        .expect("combined UI + WASM manifest must parse");
        let combined_profile =
            classify_trust_profile(&combined_ui_wasm_manifest, PluginOrigin::External);
        assert_eq!(combined_profile.risk_level, RiskLevel::High);
        assert_eq!(
            combined_profile.risk_category,
            "isolated_ui_and_opaque_wasm"
        );
        assert_eq!(combined_profile.risk_label, "High (Sandboxed UI + WASM)");
        assert_eq!(
            combined_profile.execution_model,
            PluginExecutionModel::IsolatedIframeContext
        );
        assert_eq!(
            combined_profile.isolation_level,
            PluginIsolationLevel::IframeSandbox
        );
        assert_eq!(
            combined_profile.code_auditability,
            PluginCodeAuditability::MixedScriptAndOpaqueWasm
        );
        assert_eq!(
            combined_profile.trust_requirement,
            PluginTrustRequirement::ExplicitUserTrust
        );
    }

    #[test]
    fn default_policy_blocks_external_js_ui_and_wasm_without_explicit_opt_in() {
        let mut policy = PluginTrustPolicy::new();
        assert!(!policy.allow_external_plugins());

        let js_ui_blocked = policy.evaluate_lifecycle(
            "ext-ui",
            PluginOrigin::External,
            false,
            WasmMode::None,
            false,
            false,
        );
        assert!(!js_ui_blocked.active);
        assert_eq!(js_ui_blocked.status, PluginStatus::DisabledByExternalPolicy);

        let wasm_blocked = policy.evaluate_lifecycle(
            "ext-wasm",
            PluginOrigin::External,
            false,
            WasmMode::Required,
            true,
            true,
        );
        assert!(!wasm_blocked.active);
        assert_eq!(wasm_blocked.status, PluginStatus::DisabledByExternalPolicy);

        policy.set_allow_external_plugins(true);
        let wasm_still_pending = policy.evaluate_lifecycle(
            "ext-wasm",
            PluginOrigin::External,
            false,
            WasmMode::Required,
            true,
            true,
        );
        assert!(!wasm_still_pending.active);
        assert_eq!(wasm_still_pending.status, PluginStatus::PendingWasmApproval);
        assert_eq!(
            wasm_still_pending.wasm_access,
            WasmAccessState::PendingApproval
        );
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
    plugin_spec 0.5.0
    id stratomicon-files
    name "Stratomicon files"
    version 0.1.0
    origin external
    permissions settings:read settings:write system_fs:read system_fs:write system_fs:trash os:launch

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
        assert_eq!(
            policy.approved_host_permissions_for("stratomicon-files"),
            Vec::new()
        );

        let combined_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 4cOmBiNe01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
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

    #[test]
    fn clipboard_permissions_require_external_approval_and_core_host_permissions_are_non_revocable()
    {
        use crate::registry::PluginRegistry;

        let core_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 4cOrEhOsT1 2026-12-28T00:00:00Z {
    plugin_spec 0.5.0
    id core-clip
    name "Core clipboard"
    version 0.1.0
    origin core
    permissions clipboard:read clipboard:write system_fs:read

    ui ui-main 2026-12-28T00:00:00Z {
        entry "ui/core-clip.js"
    }
}
"#,
        )
        .expect("core clipboard manifest must parse");

        let external_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 4eXtClIp01 2026-12-28T00:00:00Z {
    plugin_spec 0.5.0
    id ext-clip
    name "External clipboard"
    version 0.1.0
    origin external
    permissions clipboard:read clipboard:write

    ui ui-main 2026-12-28T00:00:00Z {
        entry "ui/ext-clip.js"
    }
}
"#,
        )
        .expect("external clipboard manifest must parse");

        assert_eq!(
            classify_risk_metadata(&external_manifest),
            (RiskLevel::High, "host_access", "High (Host access)")
        );

        let mut policy = PluginTrustPolicy::new();
        policy.set_allow_external_plugins(true);
        let mut registry = PluginRegistry::new(policy);
        registry
            .register_plugin(core_manifest, PluginOrigin::Core, None, None)
            .expect("register core plugin");
        registry
            .register_plugin(external_manifest, PluginOrigin::External, None, None)
            .expect("register external plugin");

        // Core plugin holds all declared host permissions automatically and cannot have them revoked.
        assert!(registry.has_approved_host_permission("core-clip", PluginPermission::ClipboardRead));
        assert!(
            registry.has_approved_host_permission("core-clip", PluginPermission::ClipboardWrite)
        );
        assert!(registry.has_approved_host_permission("core-clip", PluginPermission::SystemFsRead));
        assert!(registry
            .require_host_permission("core-clip", PluginPermission::ClipboardRead)
            .is_ok());
        assert!(matches!(
            registry.set_host_permissions_approval("core-clip", &[]),
            Err(crate::error::PluginError::OriginMismatch)
        ));
        let core_desc = registry
            .list_plugins()
            .into_iter()
            .find(|entry| entry.id == "core-clip")
            .expect("core descriptor");
        assert_eq!(
            core_desc.approved_host_permissions,
            vec![
                PluginPermission::ClipboardRead,
                PluginPermission::ClipboardWrite,
                PluginPermission::SystemFsRead,
            ]
        );

        // External plugin starts with zero approved clipboard permissions and can be approved independently.
        assert!(!registry.has_approved_host_permission("ext-clip", PluginPermission::ClipboardRead));
        assert!(
            !registry.has_approved_host_permission("ext-clip", PluginPermission::ClipboardWrite)
        );
        assert!(matches!(
            registry.require_host_permission("ext-clip", PluginPermission::ClipboardRead),
            Err(crate::error::PluginError::HostPermissionApprovalRequired {
                permission: "clipboard:read"
            })
        ));

        let write_only = registry
            .set_host_permissions_approval("ext-clip", &[PluginPermission::ClipboardWrite])
            .expect("approve clipboard:write independently");
        assert_eq!(
            write_only.approved_host_permissions,
            vec![PluginPermission::ClipboardWrite]
        );
        assert!(!registry.has_approved_host_permission("ext-clip", PluginPermission::ClipboardRead));
        assert!(registry.has_approved_host_permission("ext-clip", PluginPermission::ClipboardWrite));
    }

    #[test]
    fn external_plugin_with_only_ui_slot_entry_classifies_as_isolated_iframe_inspectable_script() {
        let slot_only_manifest = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 5sLoTtRuSt 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id slot-only-ext
    name "Slot only external"
    version 0.1.0
    origin external

    ui_slot slot-settings 2026-12-30T00:00:00Z {
        id settings
        region settings
        title "Settings"
        entry "ui/settings.js"
        styles "ui/settings.css"
    }
}
"#,
        )
        .expect("external manifest with per-slot entry and no root ui must parse");
        assert!(slot_only_manifest.ui.is_none());
        assert!(slot_only_manifest.has_ui_script());

        let profile = classify_trust_profile(&slot_only_manifest, PluginOrigin::External);
        assert_eq!(
            profile.execution_model,
            PluginExecutionModel::IsolatedIframeContext
        );
        assert_eq!(profile.isolation_level, PluginIsolationLevel::IframeSandbox);
        assert_eq!(
            profile.code_auditability,
            PluginCodeAuditability::InspectableScript
        );
        assert_eq!(
            profile.trust_requirement,
            PluginTrustRequirement::ExplicitUserTrust
        );
        assert_eq!(profile.risk_level, RiskLevel::Medium);
        assert_eq!(profile.risk_category, "isolated_ui_context");
        assert_eq!(profile.risk_label, "Medium (Sandboxed UI)");
    }
}
