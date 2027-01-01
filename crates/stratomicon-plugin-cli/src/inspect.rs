// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured plugin manifest, trust profile, ruleset schema, and declarative view introspection
//! (`strat-plugin inspect`).

use std::path::Path;

use serde::Serialize;
use serde_json::{Number, Value};
use stratomicon_library::{parse_nom_base_str, FileNode};
use stratomicon_plugin::{
    classify_trust_profile, compute_plugin_package_sha256_with_options, parse_declarative_view,
    parse_plugin_manifest, DeclarativeViewSpec, PackOptions, PluginCodeAuditability,
    PluginExecutionModel, PluginIsolationLevel, PluginManifest, PluginTrustProfile,
    PluginTrustRequirement, RiskLevel, MAX_MANIFEST_BYTES, MAX_RULESET_FILE_BYTES,
    MAX_VIEW_FILE_BYTES, PLUGIN_MANIFEST_FILE_NAME,
};
use stratomicon_ruleset::{
    compile, ArgSlotKind, ArgSlotRule, BlockRefBound, BlockRule, BlocksMode, CompiledRegistry,
    CompiledRulesetMeta, DefaultValue, EntityRule, FieldRule, FloatRange, IntRange, LengthRange,
    RulesetInput, SubBlockRule, TargetSelector, UnknownMemberPolicy, WildcardFieldRule,
};

use crate::check::{expected_ruleset_origin_and_namespace, read_bounded_utf8};

/// Serializable descriptor for one positional or variadic `arg` slot inside a field rule.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectArgSlot {
    /// Optional validated default value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
    /// Optional plain-text slot description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Allowed `enum` values (empty for non-`enum` slots).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub enum_values: Vec<String>,
    /// Optional inclusive `float` numeric bounds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub float_range: Option<InspectFloatRange>,
    /// Optional inclusive `int` numeric bounds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub int_range: Option<InspectIntRange>,
    /// Slot kind (`"fixed"` or `"rest"`).
    pub kind: &'static str,
    /// Optional inclusive length bounds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length_range: Option<InspectLengthRange>,
    /// Maximum variadic arguments (present when `kind == "rest"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_args: Option<usize>,
    /// Minimum variadic arguments (present when `kind == "rest"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_args: Option<usize>,
    /// True when this fixed positional slot may be omitted.
    pub optional: bool,
    /// One-based fixed slot index (present when `kind == "fixed"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<u8>,
    /// Canonical `STRAT-RULESET 0.5.0` primitive type token.
    pub primitive_type: &'static str,
}

/// Serializable child block reference bound (`allow_block` or `sub_block`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectBlockRef {
    /// Target child block directive.
    pub directive: String,
    /// Maximum permitted occurrences.
    pub max: usize,
    /// Minimum required occurrences.
    pub min: usize,
}

/// Serializable descriptor for one compiled Top-Level `block_rule`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectBlockRule {
    /// Optional wildcard `any_field` descriptor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub any_field: Option<InspectWildcardField>,
    /// Target entity directives (`["*"]` or explicit directives).
    pub applies_to: Vec<String>,
    /// Optional plain-text block description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Target Top-Level Block directive.
    pub directive: String,
    /// True when active Top-Level `block_rule`s for the enclosing Entity may embed as direct children.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub embed_blocks: bool,
    /// Ordered named field rules.
    pub fields: Vec<InspectFieldRule>,
    /// Optional tightened `max_stmts` bound.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_stmts: Option<usize>,
    /// Stable rule `<block_id>`.
    pub rule_id: String,
    /// Explicit nested sub-block bounds.
    pub sub_block_refs: Vec<InspectBlockRef>,
    /// Child sub-blocks mode (`"open"` or `"closed"`).
    pub sub_blocks_mode: &'static str,
    /// Unknown direct field policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_fields: &'static str,
    /// Unknown nested sub-block policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_sub_blocks: &'static str,
}

/// Serializable descriptor for one compiled `entity_rule`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectEntityRule {
    /// Explicit Top-Level Block bounds (`allow_block`).
    pub allow_blocks: Vec<InspectBlockRef>,
    /// Optional wildcard `any_field` descriptor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub any_field: Option<InspectWildcardField>,
    /// Top-Level Blocks mode (`"open"` or `"closed"`).
    pub blocks_mode: &'static str,
    /// Optional plain-text entity description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Target root entity directive.
    pub directive: String,
    /// Ordered named field rules.
    pub fields: Vec<InspectFieldRule>,
    /// Optional tightened `max_blocks` bound.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_blocks: Option<usize>,
    /// Optional tightened `max_stmts` bound.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_stmts: Option<usize>,
    /// Stable rule `<block_id>`.
    pub rule_id: String,
    /// Unknown Top-Level Block policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_blocks: &'static str,
    /// Unknown direct field policy (`"preserve"`, `"warn"`, or `"reject"`).
    pub unknown_fields: &'static str,
}

/// Serializable descriptor for one named `field` rule.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectFieldRule {
    /// Contiguous fixed positional argument slots (`1..=k`).
    pub args: Vec<InspectArgSlot>,
    /// Optional plain-text field description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Maximum allowed occurrences.
    pub max_occurrences: usize,
    /// Minimum required occurrences.
    pub min_occurrences: usize,
    /// Direct `<field_name>`.
    pub name: String,
    /// Optional variadic `arg rest` descriptor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rest_arg: Option<InspectArgSlot>,
}

/// Inclusive floating-point numeric range descriptor.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectFloatRange {
    /// Inclusive upper bound.
    pub max: f64,
    /// Inclusive lower bound.
    pub min: f64,
}

/// Inclusive 64-bit signed integer range descriptor.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectIntRange {
    /// Inclusive upper bound.
    pub max: i64,
    /// Inclusive lower bound.
    pub min: i64,
}

/// Inclusive length bound descriptor.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectLengthRange {
    /// Inclusive upper bound.
    pub max: usize,
    /// Inclusive lower bound.
    pub min: usize,
}

/// Complete machine-readable inspection contract produced by `strat-plugin inspect`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectReport {
    /// Parsed declarative views declared in `plugin.nom`.
    pub declarative_views: Vec<DeclarativeViewSpec>,
    /// Validated `plugin.nom` manifest.
    pub manifest: PluginManifest,
    /// Canonical `stratomicon-plugin-sha256-v1` lowercase hexadecimal digest.
    pub package_sha256: String,
    /// Compiled `STRAT-RULESET 0.5.0` schema descriptors.
    pub rulesets: Vec<InspectRuleset>,
    /// Sorted list of canonical runtime files inside the package.
    pub runtime_files: Vec<String>,
    /// Computed execution, isolation, auditability, and risk classification.
    pub trust_profile: InspectTrustProfile,
}

/// Serializable descriptor for one compiled `ruleset_file`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectRuleset {
    /// Compiled Top-Level `block_rule` descriptors defined in this ruleset.
    pub block_rules: Vec<InspectBlockRule>,
    /// Optional plain-text ruleset description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Ruleset root `<entity_id>`.
    pub entity_id: String,
    /// Compiled `entity_rule` descriptors defined in this ruleset.
    pub entity_rules: Vec<InspectEntityRule>,
    /// Verified ruleset namespace (`"core"` or `<plugin_id>`).
    pub namespace: String,
    /// Declared `ruleset_spec` version (`"0.5.0"`).
    pub ruleset_spec: String,
    /// Compiled `sub_block_rule` descriptors defined in this ruleset.
    pub sub_block_rules: Vec<InspectSubBlockRule>,
    /// Declared ruleset `SemVer` 2.0.0 version.
    pub version: String,
}

/// Serializable descriptor for one compiled `sub_block_rule`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectSubBlockRule {
    /// Optional wildcard `any_field` descriptor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub any_field: Option<InspectWildcardField>,
    /// Optional plain-text sub-block description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Target sub-block directive.
    pub directive: String,
    /// True when active Top-Level `block_rule`s for the enclosing Entity may embed as direct children.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub embed_blocks: bool,
    /// Ordered named field rules.
    pub fields: Vec<InspectFieldRule>,
    /// True when this unprefixed external sub-block binds strictly within its owning namespace.
    pub is_plugin_private: bool,
    /// Optional tightened `max_stmts` bound.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_stmts: Option<usize>,
    /// Parent directive selector (`["*"]` or explicit parent directives).
    pub parents: Vec<String>,
    /// Stable rule `<block_id>`.
    pub rule_id: String,
    /// Explicit nested sub-block bounds.
    pub sub_block_refs: Vec<InspectBlockRef>,
    /// Child sub-blocks mode (`"open"` or `"closed"`).
    pub sub_blocks_mode: &'static str,
    /// Unknown direct field policy.
    pub unknown_fields: &'static str,
    /// Unknown nested sub-block policy.
    pub unknown_sub_blocks: &'static str,
}

/// Serializable trust, isolation, auditability, and risk profile derived from `plugin.nom`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectTrustProfile {
    /// Source code auditability classification.
    pub code_auditability: PluginCodeAuditability,
    /// Runtime execution model.
    pub execution_model: PluginExecutionModel,
    /// Enforced runtime isolation boundary.
    pub isolation_level: PluginIsolationLevel,
    /// Detailed risk category identifier.
    pub risk_category: &'static str,
    /// Sentence-case risk badge label.
    pub risk_label: &'static str,
    /// Automatic risk severity level.
    pub risk_level: RiskLevel,
    /// User trust and explicit-consent requirement.
    pub trust_requirement: PluginTrustRequirement,
}

impl From<PluginTrustProfile> for InspectTrustProfile {
    fn from(profile: PluginTrustProfile) -> Self {
        Self {
            code_auditability: profile.code_auditability,
            execution_model: profile.execution_model,
            isolation_level: profile.isolation_level,
            risk_category: profile.risk_category,
            risk_label: profile.risk_label,
            risk_level: profile.risk_level,
            trust_requirement: profile.trust_requirement,
        }
    }
}

/// Serializable descriptor for a wildcard `any_field` rule.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectWildcardField {
    /// Contiguous fixed positional argument slots (`1..=k`).
    pub args: Vec<InspectArgSlot>,
    /// Optional plain-text description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Maximum allowed occurrences.
    pub max_occurrences: usize,
    /// Minimum required occurrences.
    pub min_occurrences: usize,
    /// Optional variadic `arg rest` descriptor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rest_arg: Option<InspectArgSlot>,
    /// True when duplicate wildcard keys emit `DuplicateFieldKey`.
    pub unique_keys: bool,
}

/// Inspects `plugin_dir`, returning a structured [`InspectReport`] covering manifest, trust
/// profile, canonical SHA-256, runtime files, compiled ruleset schemas, and declarative views.
///
/// # Errors
///
/// Returns a concise Sentence-case error string when manifest parsing, scanning, ruleset
/// compilation, or view parsing fails.
pub fn inspect_plugin_directory(
    plugin_dir: &Path,
    options: PackOptions,
) -> Result<InspectReport, String> {
    let manifest_source = read_bounded_utf8(
        &plugin_dir.join(PLUGIN_MANIFEST_FILE_NAME),
        MAX_MANIFEST_BYTES,
    )
    .map_err(|reason| format!("Cannot read `{PLUGIN_MANIFEST_FILE_NAME}`: {reason}"))?;
    let manifest = parse_plugin_manifest(&manifest_source)
        .map_err(|error| format!("Invalid `{PLUGIN_MANIFEST_FILE_NAME}`: {error}"))?;
    manifest
        .validate()
        .map_err(|error| format!("Invalid `{PLUGIN_MANIFEST_FILE_NAME}`: {error}"))?;

    let (package_sha256, runtime_files) =
        compute_plugin_package_sha256_with_options(plugin_dir, options)
            .map_err(|error| format!("Cannot scan plugin package: {error}"))?;

    let trust_profile =
        InspectTrustProfile::from(classify_trust_profile(&manifest, manifest.origin));
    let rulesets = compile_inspect_rulesets(plugin_dir, &manifest)?;
    let declarative_views = parse_inspect_views(plugin_dir, &manifest)?;

    Ok(InspectReport {
        declarative_views,
        manifest,
        package_sha256,
        rulesets,
        runtime_files,
        trust_profile,
    })
}

/// Formats a [`BlocksMode`] into its canonical lowercase token.
const fn blocks_mode_str(mode: BlocksMode) -> &'static str {
    match mode {
        BlocksMode::Closed => "closed",
        BlocksMode::Open => "open",
    }
}

/// Builds one [`InspectRuleset`] by collecting all rules belonging to `meta.entity_id`.
fn build_inspect_ruleset(
    meta: &CompiledRulesetMeta,
    registry: &CompiledRegistry,
) -> InspectRuleset {
    let entity_rules = registry
        .entity_rules()
        .iter()
        .filter(|rule| rule.ruleset_id() == meta.entity_id)
        .map(convert_entity_rule)
        .collect();
    let block_rules = registry
        .all_block_rules()
        .iter()
        .filter(|rule| rule.ruleset_id() == meta.entity_id)
        .map(convert_block_rule)
        .collect();
    let sub_block_rules = registry
        .all_sub_block_rules()
        .iter()
        .filter(|rule| rule.ruleset_id() == meta.entity_id)
        .map(convert_sub_block_rule)
        .collect();

    InspectRuleset {
        block_rules,
        description: meta.description.clone(),
        entity_id: meta.entity_id.clone(),
        entity_rules,
        namespace: meta.namespace.clone(),
        ruleset_spec: meta.ruleset_spec.clone(),
        sub_block_rules,
        version: meta.version.clone(),
    }
}

/// Compiles all declared `ruleset_file` entries into serializable [`InspectRuleset`] descriptors.
fn compile_inspect_rulesets(
    plugin_dir: &Path,
    manifest: &PluginManifest,
) -> Result<Vec<InspectRuleset>, String> {
    if manifest.rulesets.is_empty() {
        return Ok(Vec::new());
    }
    let mut parsed_nodes: Vec<FileNode> = Vec::with_capacity(manifest.rulesets.len());
    for decl in &manifest.rulesets {
        parsed_nodes.push(parse_single_ruleset_file(plugin_dir, &decl.path)?);
    }

    let (origin, namespace) = expected_ruleset_origin_and_namespace(manifest);
    let inputs: Vec<RulesetInput<'_>> = parsed_nodes
        .iter()
        .map(|file_node| RulesetInput {
            file_node,
            origin,
            verified_namespace: namespace,
        })
        .collect();
    let registry =
        compile(&inputs).map_err(|error| format!("Ruleset compilation failed: {error}"))?;
    Ok(extract_registry_rulesets(&registry))
}

/// Converts an [`ArgSlotRule`] into an [`InspectArgSlot`].
fn convert_arg_slot(slot: &ArgSlotRule) -> InspectArgSlot {
    let (kind, position, min_args, max_args) = match slot.kind() {
        ArgSlotKind::Fixed(pos) => ("fixed", Some(pos), None, None),
        ArgSlotKind::Rest { max_args, min_args } => ("rest", None, Some(min_args), Some(max_args)),
    };
    InspectArgSlot {
        default_value: slot.default_value().map(convert_default_value),
        description: slot.description().map(str::to_owned),
        enum_values: slot.enum_values().to_vec(),
        float_range: slot.float_range().map(convert_float_range),
        int_range: slot.int_range().map(convert_int_range),
        kind,
        length_range: slot.length_range().map(convert_length_range),
        max_args,
        min_args,
        optional: slot.optional(),
        position,
        primitive_type: slot.primitive_type().as_str(),
    }
}

/// Converts a [`BlockRefBound`] into an [`InspectBlockRef`].
fn convert_block_ref(bound: &BlockRefBound) -> InspectBlockRef {
    InspectBlockRef {
        directive: bound.directive.clone(),
        max: bound.max,
        min: bound.min,
    }
}

/// Converts a [`BlockRule`] into an [`InspectBlockRule`].
fn convert_block_rule(rule: &BlockRule) -> InspectBlockRule {
    InspectBlockRule {
        any_field: rule.any_field().map(convert_wildcard_field),
        applies_to: convert_target_selector(rule.applies_to()),
        description: rule.description().map(str::to_owned),
        directive: rule.directive().to_owned(),
        embed_blocks: rule.embed_blocks(),
        fields: rule.fields().iter().map(convert_field_rule).collect(),
        max_stmts: rule.max_stmts(),
        rule_id: rule.rule_id().to_owned(),
        sub_block_refs: rule
            .sub_block_refs()
            .iter()
            .map(convert_block_ref)
            .collect(),
        sub_blocks_mode: blocks_mode_str(rule.sub_blocks_mode()),
        unknown_fields: unknown_policy_str(rule.unknown_fields()),
        unknown_sub_blocks: unknown_policy_str(rule.unknown_sub_blocks()),
    }
}

/// Converts a typed [`DefaultValue`] into a JSON [`Value`].
fn convert_default_value(value: &DefaultValue) -> Value {
    match value {
        DefaultValue::Bool(flag) => Value::Bool(*flag),
        DefaultValue::Int(integer) => Value::Number(Number::from(*integer)),
        DefaultValue::Float(float_val) => {
            Number::from_f64(*float_val).map_or(Value::Null, Value::Number)
        }
        DefaultValue::Date(text)
        | DefaultValue::Enum(text)
        | DefaultValue::Ident(text)
        | DefaultValue::Semver(text)
        | DefaultValue::String(text)
        | DefaultValue::Url(text) => Value::String(text.clone()),
        DefaultValue::UtcTimestamp(ts) => Value::String(ts.format_rfc3339_utc()),
    }
}

/// Converts an [`EntityRule`] into an [`InspectEntityRule`].
fn convert_entity_rule(rule: &EntityRule) -> InspectEntityRule {
    InspectEntityRule {
        allow_blocks: rule.allow_blocks().iter().map(convert_block_ref).collect(),
        any_field: rule.any_field().map(convert_wildcard_field),
        blocks_mode: blocks_mode_str(rule.blocks_mode()),
        description: rule.description().map(str::to_owned),
        directive: rule.directive().to_owned(),
        fields: rule.fields().iter().map(convert_field_rule).collect(),
        max_blocks: rule.max_blocks(),
        max_stmts: rule.max_stmts(),
        rule_id: rule.rule_id().to_owned(),
        unknown_blocks: unknown_policy_str(rule.unknown_blocks()),
        unknown_fields: unknown_policy_str(rule.unknown_fields()),
    }
}

/// Converts a [`FieldRule`] into an [`InspectFieldRule`].
fn convert_field_rule(rule: &FieldRule) -> InspectFieldRule {
    InspectFieldRule {
        args: rule.fixed_args().iter().map(convert_arg_slot).collect(),
        description: rule.description().map(str::to_owned),
        max_occurrences: rule.max_occurrences(),
        min_occurrences: rule.min_occurrences(),
        name: rule.name().to_owned(),
        rest_arg: rule.rest_arg().map(convert_arg_slot),
    }
}

/// Converts a [`FloatRange`] into an [`InspectFloatRange`].
const fn convert_float_range(range: FloatRange) -> InspectFloatRange {
    InspectFloatRange {
        max: range.max,
        min: range.min,
    }
}

/// Converts an [`IntRange`] into an [`InspectIntRange`].
const fn convert_int_range(range: IntRange) -> InspectIntRange {
    InspectIntRange {
        max: range.max,
        min: range.min,
    }
}

/// Converts a [`LengthRange`] into an [`InspectLengthRange`].
const fn convert_length_range(range: LengthRange) -> InspectLengthRange {
    InspectLengthRange {
        max: range.max,
        min: range.min,
    }
}

/// Converts a [`SubBlockRule`] into an [`InspectSubBlockRule`].
fn convert_sub_block_rule(rule: &SubBlockRule) -> InspectSubBlockRule {
    InspectSubBlockRule {
        any_field: rule.any_field().map(convert_wildcard_field),
        description: rule.description().map(str::to_owned),
        directive: rule.directive().to_owned(),
        embed_blocks: rule.embed_blocks(),
        fields: rule.fields().iter().map(convert_field_rule).collect(),
        is_plugin_private: rule.is_plugin_private(),
        max_stmts: rule.max_stmts(),
        parents: convert_target_selector(rule.parents()),
        rule_id: rule.rule_id().to_owned(),
        sub_block_refs: rule
            .sub_block_refs()
            .iter()
            .map(convert_block_ref)
            .collect(),
        sub_blocks_mode: blocks_mode_str(rule.sub_blocks_mode()),
        unknown_fields: unknown_policy_str(rule.unknown_fields()),
        unknown_sub_blocks: unknown_policy_str(rule.unknown_sub_blocks()),
    }
}

/// Converts a [`TargetSelector`] into `["*"]` or its explicit directive list.
fn convert_target_selector(selector: &TargetSelector) -> Vec<String> {
    match selector {
        TargetSelector::Wildcard => vec!["*".to_owned()],
        TargetSelector::Explicit(targets) => targets.clone(),
    }
}

/// Converts a [`WildcardFieldRule`] into an [`InspectWildcardField`].
fn convert_wildcard_field(rule: &WildcardFieldRule) -> InspectWildcardField {
    InspectWildcardField {
        args: rule.fixed_args().iter().map(convert_arg_slot).collect(),
        description: rule.description().map(str::to_owned),
        max_occurrences: rule.max_occurrences(),
        min_occurrences: rule.min_occurrences(),
        rest_arg: rule.rest_arg().map(convert_arg_slot),
        unique_keys: rule.unique_keys(),
    }
}

/// Groups all compiled rules from `registry` under their originating [`CompiledRulesetMeta`].
fn extract_registry_rulesets(registry: &CompiledRegistry) -> Vec<InspectRuleset> {
    registry
        .rulesets()
        .iter()
        .map(|meta| build_inspect_ruleset(meta, registry))
        .collect()
}

/// Parses all declared `view_file` entries inside `plugin_dir`.
fn parse_inspect_views(
    plugin_dir: &Path,
    manifest: &PluginManifest,
) -> Result<Vec<DeclarativeViewSpec>, String> {
    let mut views = Vec::with_capacity(manifest.views.len());
    for decl in &manifest.views {
        views.push(parse_single_view_file(plugin_dir, &decl.path)?);
    }
    Ok(views)
}

/// Reads and parses one `ruleset_file` into a Layer 1 [`FileNode`].
fn parse_single_ruleset_file(plugin_dir: &Path, relative_path: &str) -> Result<FileNode, String> {
    let source = read_bounded_utf8(&plugin_dir.join(relative_path), MAX_RULESET_FILE_BYTES)
        .map_err(|reason| format!("Cannot read ruleset `{relative_path}`: {reason}"))?;
    parse_nom_base_str(&source)
        .map_err(|error| format!("Failed to parse ruleset `{relative_path}`: {error}"))
}

/// Reads and parses one `view_file` into a validated [`DeclarativeViewSpec`].
fn parse_single_view_file(
    plugin_dir: &Path,
    relative_path: &str,
) -> Result<DeclarativeViewSpec, String> {
    let source = read_bounded_utf8(&plugin_dir.join(relative_path), MAX_VIEW_FILE_BYTES)
        .map_err(|reason| format!("Cannot read declarative view `{relative_path}`: {reason}"))?;
    parse_declarative_view(&source)
        .map_err(|error| format!("Invalid declarative view `{relative_path}`: {error}"))
}

/// Formats an [`UnknownMemberPolicy`] into its canonical lowercase token.
const fn unknown_policy_str(policy: UnknownMemberPolicy) -> &'static str {
    match policy {
        UnknownMemberPolicy::Preserve => "preserve",
        UnknownMemberPolicy::Reject => "reject",
        UnknownMemberPolicy::Warn => "warn",
    }
}
