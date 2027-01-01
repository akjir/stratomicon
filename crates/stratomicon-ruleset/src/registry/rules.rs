// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Compiled rule descriptors (`EntityRule`, `BlockRule`, `SubBlockRule`), ruleset metadata, and
//! internal builder payloads for [`crate::registry::CompiledRegistry`].

use std::collections::BTreeMap;

use crate::model::{
    BlockRefBound, BlocksMode, FieldRule, RulesetOrigin, TargetSelector, UnknownMemberPolicy,
    WildcardFieldRule,
};

/// Generates the shared `RuleCommon` public and crate-internal accessors on a rule descriptor.
macro_rules! impl_rule_common_accessors {
    ($subject:literal, $directive_doc:literal, $rule_kind:literal) => {
        /// Returns the optional wildcard `any_field` rule.
        #[must_use]
        pub const fn any_field(&self) -> Option<&WildcardFieldRule> {
            self.common.any_field.as_ref()
        }

        #[doc = concat!("Returns the optional plain-text ", $subject, " description.")]
        #[must_use]
        pub fn description(&self) -> Option<&str> {
            self.common.description.as_deref()
        }

        #[doc = concat!("Returns the target ", $directive_doc, " directive name.")]
        #[must_use]
        pub fn directive(&self) -> &str {
            &self.common.directive
        }

        /// Looks up a named [`FieldRule`] by `<field_name>` in `O(log F)` time.
        #[must_use]
        pub fn field_by_name(&self, name: &str) -> Option<&FieldRule> {
            self.common.field_by_name(name)
        }

        /// Returns all named [`FieldRule`]s in rule declaration order.
        #[must_use]
        pub fn fields(&self) -> &[FieldRule] {
            &self.common.fields
        }

        /// Returns the optional tightened `max_stmts` bound.
        #[must_use]
        pub const fn max_stmts(&self) -> Option<usize> {
            self.common.max_stmts
        }

        /// Returns the owning ruleset namespace (`"core"` or `<plugin_id>`).
        #[must_use]
        pub fn namespace(&self) -> &str {
            &self.common.namespace
        }

        /// Returns the verified trust origin of the defining ruleset.
        #[must_use]
        pub const fn origin(&self) -> RulesetOrigin {
            self.common.origin
        }

        #[doc = concat!("Returns the stable `NOM Base` `<block_id>` of this `", $rule_kind, "`.")]
        #[must_use]
        pub fn rule_id(&self) -> &str {
            &self.common.rule_id
        }

        /// Returns the originating `ruleset` `<entity_id>`.
        #[must_use]
        pub fn ruleset_id(&self) -> &str {
            &self.common.ruleset_id
        }

        /// Returns the unknown direct Field policy.
        #[must_use]
        pub const fn unknown_fields(&self) -> UnknownMemberPolicy {
            self.common.unknown_fields
        }

        /// Returns the index of a named [`FieldRule`] in declaration order.
        #[must_use]
        pub(crate) fn field_index_by_name(&self, name: &str) -> Option<usize> {
            self.common.field_index.get(name).copied()
        }
    };
}

/// Generates the shared `SubBlockContainer` public and crate-internal accessors on a block rule.
macro_rules! impl_sub_block_container_accessors {
    ($mode_subject:literal) => {
        /// Returns true when `child_directive` is explicitly listed in `sub_block`.
        #[must_use]
        pub fn allows_sub_block(&self, child_directive: &str) -> bool {
            self.sub_blocks.ref_index.contains_key(child_directive)
        }

        /// Returns true when active Top-Level `block_rule`s for the enclosing Entity may embed as direct children.
        #[must_use]
        pub const fn embed_blocks(&self) -> bool {
            self.sub_blocks.embed_blocks
        }

        /// Returns explicit `sub_block` cardinality bounds in declaration order.
        #[must_use]
        pub fn sub_block_refs(&self) -> &[BlockRefBound] {
            &self.sub_blocks.refs
        }

        #[doc = concat!("Returns whether ", $mode_subject, " are `open` or `closed`.")]
        #[must_use]
        pub const fn sub_blocks_mode(&self) -> BlocksMode {
            self.sub_blocks.mode
        }

        /// Returns the unknown Nested Sub-Block policy (active when `sub_blocks_mode == Open`).
        #[must_use]
        pub const fn unknown_sub_blocks(&self) -> UnknownMemberPolicy {
            self.sub_blocks.unknown_policy
        }

        /// Returns the declaration-order index of an explicit `sub_block` reference, if present.
        #[must_use]
        pub(crate) fn sub_block_index_by_directive(&self, child_directive: &str) -> Option<usize> {
            self.sub_blocks.ref_index.get(child_directive).copied()
        }
    };
}

/// Compiled read-only descriptor for a Top-Level `block_rule` (`STRAT-RULESET-005`).
#[derive(Clone, Debug, PartialEq)]
pub struct BlockRule {
    applies_to: TargetSelector,
    common: RuleCommon,
    sub_blocks: SubBlockContainer,
}

impl BlockRule {
    /// Returns the Entity target selector (`*` or explicit Entity directives).
    #[must_use]
    pub const fn applies_to(&self) -> &TargetSelector {
        &self.applies_to
    }

    impl_rule_common_accessors!("block", "Top-Level Block", "block_rule");
    impl_sub_block_container_accessors!("Nested Sub-Blocks");

    /// Constructs a validated [`BlockRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: BlockRuleParts) -> Self {
        Self {
            applies_to: parts.applies_to,
            common: RuleCommon::from_parts(parts.common),
            sub_blocks: SubBlockContainer::from_parts(parts.sub_blocks),
        }
    }
}

/// Read-only metadata descriptor for one compiled `ruleset` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompiledRulesetMeta {
    /// Optional plain-text ruleset summary.
    pub description: Option<String>,
    /// Ruleset root Entity `<entity_id>`.
    pub entity_id: String,
    /// Verified ruleset namespace (`"core"` or `<plugin_id>`).
    pub namespace: String,
    /// Verified trust origin (`Core` or `External`).
    pub origin: RulesetOrigin,
    /// Exact `ruleset_spec` token (`"0.5.0"`).
    pub ruleset_spec: String,
    /// Declared strict `SemVer` 2.0.0 ruleset version.
    pub version: String,
}

/// Compiled read-only descriptor for an `entity_rule` (`STRAT-RULESET-005`).
#[derive(Clone, Debug, PartialEq)]
pub struct EntityRule {
    blocks: SubBlockContainer,
    common: RuleCommon,
    max_blocks: Option<usize>,
}

impl EntityRule {
    /// Returns explicit `allow_block` cardinality bounds in declaration order.
    #[must_use]
    pub fn allow_blocks(&self) -> &[BlockRefBound] {
        &self.blocks.refs
    }

    /// Returns true when `block_directive` is explicitly listed in `allow_block`.
    #[must_use]
    pub fn allows_block(&self, block_directive: &str) -> bool {
        self.blocks.ref_index.contains_key(block_directive)
    }

    /// Returns whether Top-Level Blocks are `open` or `closed`.
    #[must_use]
    pub const fn blocks_mode(&self) -> BlocksMode {
        self.blocks.mode
    }

    /// Returns the optional tightened `max_blocks` bound.
    #[must_use]
    pub const fn max_blocks(&self) -> Option<usize> {
        self.max_blocks
    }

    /// Returns the unknown Top-Level Block policy (active when `blocks_mode == Open`).
    #[must_use]
    pub const fn unknown_blocks(&self) -> UnknownMemberPolicy {
        self.blocks.unknown_policy
    }

    impl_rule_common_accessors!("Entity", "root Entity", "entity_rule");

    /// Returns the declaration-order index of an explicit `allow_block` reference, if present.
    #[must_use]
    pub(crate) fn allow_block_index_by_directive(&self, block_directive: &str) -> Option<usize> {
        self.blocks.ref_index.get(block_directive).copied()
    }

    /// Constructs a validated [`EntityRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: EntityRuleParts) -> Self {
        Self {
            blocks: SubBlockContainer::from_parts(parts.blocks),
            common: RuleCommon::from_parts(parts.common),
            max_blocks: parts.max_blocks,
        }
    }
}

/// Compiled read-only descriptor for a `sub_block_rule` (`STRAT-RULESET-005`).
#[derive(Clone, Debug, PartialEq)]
pub struct SubBlockRule {
    common: RuleCommon,
    is_plugin_private: bool,
    parents: TargetSelector,
    sub_blocks: SubBlockContainer,
}

impl SubBlockRule {
    /// Returns true when this unprefixed External rule binds strictly to parents of the same namespace.
    #[must_use]
    pub const fn is_plugin_private(&self) -> bool {
        self.is_plugin_private
    }

    /// Returns the enclosing parent target selector (`*` or explicit directives).
    #[must_use]
    pub const fn parents(&self) -> &TargetSelector {
        &self.parents
    }

    impl_rule_common_accessors!("Sub-Block", "Nested Sub-Block", "sub_block_rule");
    impl_sub_block_container_accessors!("nested child Sub-Blocks");

    /// Constructs a validated [`SubBlockRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: SubBlockRuleParts) -> Self {
        Self {
            common: RuleCommon::from_parts(parts.common),
            is_plugin_private: parts.is_plugin_private,
            parents: parts.parents,
            sub_blocks: SubBlockContainer::from_parts(parts.sub_blocks),
        }
    }
}

/// Internal builder payload for [`BlockRule`].
pub(crate) struct BlockRuleParts {
    pub(crate) applies_to: TargetSelector,
    pub(crate) common: RuleCommonParts,
    pub(crate) sub_blocks: SubBlockContainerParts,
}

/// Internal builder payload for [`EntityRule`].
pub(crate) struct EntityRuleParts {
    pub(crate) blocks: SubBlockContainerParts,
    pub(crate) common: RuleCommonParts,
    pub(crate) max_blocks: Option<usize>,
}

/// Internal builder payload for shared rule metadata and direct Field rules.
pub(crate) struct RuleCommonParts {
    pub(crate) any_field: Option<WildcardFieldRule>,
    pub(crate) description: Option<String>,
    pub(crate) directive: String,
    pub(crate) fields: Vec<FieldRule>,
    pub(crate) max_stmts: Option<usize>,
    pub(crate) namespace: String,
    pub(crate) origin: RulesetOrigin,
    pub(crate) rule_id: String,
    pub(crate) ruleset_id: String,
    pub(crate) unknown_fields: UnknownMemberPolicy,
}

/// Internal builder payload for child block or sub-block containment rules.
pub(crate) struct SubBlockContainerParts {
    pub(crate) embed_blocks: bool,
    pub(crate) mode: BlocksMode,
    pub(crate) refs: Vec<BlockRefBound>,
    pub(crate) unknown_policy: UnknownMemberPolicy,
}

/// Internal builder payload for [`SubBlockRule`].
pub(crate) struct SubBlockRuleParts {
    pub(crate) common: RuleCommonParts,
    pub(crate) is_plugin_private: bool,
    pub(crate) parents: TargetSelector,
    pub(crate) sub_blocks: SubBlockContainerParts,
}

/// Shared descriptor fields and precomputed field lookup index embedded by all rule types.
#[derive(Clone, Debug, PartialEq)]
struct RuleCommon {
    any_field: Option<WildcardFieldRule>,
    description: Option<String>,
    directive: String,
    field_index: BTreeMap<String, usize>,
    fields: Vec<FieldRule>,
    max_stmts: Option<usize>,
    namespace: String,
    origin: RulesetOrigin,
    rule_id: String,
    ruleset_id: String,
    unknown_fields: UnknownMemberPolicy,
}

impl RuleCommon {
    /// Builds [`RuleCommon`] with a precomputed `<field_name> -> declaration index` table.
    fn from_parts(parts: RuleCommonParts) -> Self {
        let field_index = build_field_index(&parts.fields);
        Self {
            any_field: parts.any_field,
            description: parts.description,
            directive: parts.directive,
            field_index,
            fields: parts.fields,
            max_stmts: parts.max_stmts,
            namespace: parts.namespace,
            origin: parts.origin,
            rule_id: parts.rule_id,
            ruleset_id: parts.ruleset_id,
            unknown_fields: parts.unknown_fields,
        }
    }

    /// Looks up a named [`FieldRule`] by `<field_name>` in `O(log F)` time.
    fn field_by_name(&self, name: &str) -> Option<&FieldRule> {
        self.field_index
            .get(name)
            .and_then(|&field_index| self.fields.get(field_index))
    }
}

/// Shared child block or sub-block containment policy and precomputed reference index.
#[derive(Clone, Debug, PartialEq)]
struct SubBlockContainer {
    embed_blocks: bool,
    mode: BlocksMode,
    ref_index: BTreeMap<String, usize>,
    refs: Vec<BlockRefBound>,
    unknown_policy: UnknownMemberPolicy,
}

impl SubBlockContainer {
    /// Builds [`SubBlockContainer`] with a precomputed `<directive> -> declaration index` table.
    fn from_parts(parts: SubBlockContainerParts) -> Self {
        let ref_index = build_block_ref_index(&parts.refs);
        Self {
            embed_blocks: parts.embed_blocks,
            mode: parts.mode,
            ref_index,
            refs: parts.refs,
            unknown_policy: parts.unknown_policy,
        }
    }
}

/// Builds a `<directive> -> declaration index` lookup table for explicit block references.
fn build_block_ref_index(refs: &[BlockRefBound]) -> BTreeMap<String, usize> {
    let mut index = BTreeMap::new();
    for (position, entry) in refs.iter().enumerate() {
        index.insert(entry.directive.clone(), position);
    }
    index
}

/// Builds a `<field_name> -> declaration index` lookup table for named [`FieldRule`]s.
fn build_field_index(fields: &[FieldRule]) -> BTreeMap<String, usize> {
    let mut index = BTreeMap::new();
    for (position, field) in fields.iter().enumerate() {
        index.insert(field.name().to_owned(), position);
    }
    index
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::parser::parse_nom_base_str;

    use crate::compiler::{compile, RulesetInput};
    use crate::model::{BlocksMode, FieldRule, RulesetOrigin, TargetSelector, UnknownMemberPolicy};

    const SAMPLE_RULESET: &str = r#"NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule e1 2026-12-05T12:00:00Z {
        directive doc
        description "Document root"
        blocks open
        unknown_blocks warn
        unknown_fields reject
        max_blocks 10
        max_stmts 20
        allow_block section 1 3
        field title_field {
            name label
            cardinality 0 1
            arg 1 {
                type string
            }
        }
    }
    block_rule b1 2026-12-05T12:00:00Z {
        directive section
        description "Section block"
        applies_to doc
        sub_blocks open
        unknown_sub_blocks reject
        unknown_fields warn
        max_stmts 12
        sub_block item 0 5
        field sec_field {
            name heading
            cardinality 1 1
            arg 1 {
                type string
            }
        }
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive item
        description "Section item"
        parent section
        sub_blocks closed
        unknown_fields preserve
        max_stmts 4
        sub_block leaf 0 2
        field item_field {
            name value
            cardinality 1 1
            arg 1 {
                type int
            }
        }
    }
}
"#;

    #[test]
    fn entity_block_and_sub_block_rules_preserve_all_accessors_and_indices() {
        let ruleset = parse_nom_base_str(SAMPLE_RULESET).expect("valid ruleset L1");
        let registry = compile(&[RulesetInput {
            file_node: &ruleset,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("compile ruleset");

        let entity_rule = registry.entity_rule("doc").expect("entity rule");
        assert_eq!(entity_rule.directive(), "doc");
        assert_eq!(entity_rule.description(), Some("Document root"));
        assert_eq!(entity_rule.blocks_mode(), BlocksMode::Open);
        assert_eq!(entity_rule.unknown_blocks(), UnknownMemberPolicy::Warn);
        assert_eq!(entity_rule.unknown_fields(), UnknownMemberPolicy::Reject);
        assert_eq!(entity_rule.max_blocks(), Some(10));
        assert_eq!(entity_rule.max_stmts(), Some(20));
        assert_eq!(entity_rule.namespace(), "core");
        assert_eq!(entity_rule.origin(), RulesetOrigin::Core);
        assert_eq!(entity_rule.rule_id(), "e1");
        assert_eq!(entity_rule.ruleset_id(), "1a2b3c4d5e");
        assert!(entity_rule.allows_block("section"));
        assert!(!entity_rule.allows_block("other"));
        assert_eq!(entity_rule.allow_blocks().len(), 1);
        assert_eq!(
            entity_rule.allow_block_index_by_directive("section"),
            Some(0)
        );
        assert_eq!(entity_rule.field_index_by_name("label"), Some(0));
        assert_eq!(
            entity_rule.field_by_name("label").map(FieldRule::name),
            Some("label")
        );
        assert!(entity_rule.any_field().is_none());

        let block_rule = registry
            .resolve_block_rule("doc", "section", true)
            .expect("block rule");
        assert_eq!(block_rule.directive(), "section");
        assert_eq!(block_rule.description(), Some("Section block"));
        assert_eq!(
            block_rule.applies_to(),
            &TargetSelector::Explicit(vec!["doc".to_owned()])
        );
        assert_eq!(block_rule.sub_blocks_mode(), BlocksMode::Open);
        assert_eq!(block_rule.unknown_sub_blocks(), UnknownMemberPolicy::Reject);
        assert_eq!(block_rule.unknown_fields(), UnknownMemberPolicy::Warn);
        assert_eq!(block_rule.max_stmts(), Some(12));
        assert!(block_rule.allows_sub_block("item"));
        assert_eq!(block_rule.sub_block_refs().len(), 1);
        assert_eq!(block_rule.sub_block_index_by_directive("item"), Some(0));
        assert_eq!(block_rule.field_index_by_name("heading"), Some(0));
        assert_eq!(block_rule.fields().len(), 1);

        let sub_rule = registry
            .resolve_sub_block_rule("core", "section", "item", false)
            .expect("sub_block rule");
        assert_eq!(sub_rule.directive(), "item");
        assert_eq!(sub_rule.description(), Some("Section item"));
        assert_eq!(
            sub_rule.parents(),
            &TargetSelector::Explicit(vec!["section".to_owned()])
        );
        assert!(!sub_rule.is_plugin_private());
        assert_eq!(sub_rule.sub_blocks_mode(), BlocksMode::Closed);
        assert_eq!(sub_rule.unknown_sub_blocks(), UnknownMemberPolicy::Preserve);
        assert_eq!(sub_rule.unknown_fields(), UnknownMemberPolicy::Preserve);
        assert_eq!(sub_rule.max_stmts(), Some(4));
        assert!(sub_rule.allows_sub_block("leaf"));
        assert_eq!(sub_rule.sub_block_refs().len(), 1);
        assert_eq!(sub_rule.sub_block_index_by_directive("leaf"), Some(0));
        assert_eq!(sub_rule.field_index_by_name("value"), Some(0));
    }
}
