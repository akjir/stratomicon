// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind universal `NOM Base 1.0.0` data contracts, link extraction, and `SQLite` summary types.

use std::collections::BTreeMap;

pub use stratomicon_library::nom_base::{
    ArgumentToken, BlockMember, BlockNode, DeletedBlockRecord, EntityNode, FieldNode, FileNode,
};
pub use stratomicon_library::NomUtcTimestamp;
use stratomicon_ruleset::{CompileError, DiagnosticSeverity, ValidationReport};

use crate::index_health::IndexHealthStatus;

use super::diagnostic::NomDiagnostic;

/// Incoming backlink pointing to a target entity from another entity's field or inline text.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BacklinkEntry {
    /// Optional explicit display label written in the source inline interlink.
    pub label: Option<String>,
    /// Distinguishes inline `[[...]]` links from ruleset-typed `entity_id`/`node_address` field references.
    pub link_kind: LinkKind,
    /// Optional colon-joined source block path where the link appeared (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Stable 10-character Base62 ID of the referencing entity.
    pub source_entity_id: String,
    /// Field name within the source entity or block.
    pub source_field: String,
    /// Relative `.nom` path of the referencing entity.
    pub source_relative_path: String,
    /// Display title derived from the referencing `.nom` filename stem.
    pub source_title_plain: String,
}

/// Parameters used to create a new Layer-1-valid `.nom` entity inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreateEntityRequest {
    /// Optional rule-blind `key=value` Entity header attributes (`0..=16`).
    pub attributes: BTreeMap<String, String>,
    /// Optional initial Top-Level Blocks supplied by the caller or plugin.
    pub blocks: Vec<BlockNode>,
    /// Target root `<entity_directive>` (must satisfy `NOM-LEX-003` and not equal `"deleted"`).
    pub directive: String,
    /// Optional initial direct Entity Fields supplied by the caller or plugin.
    pub fields: Vec<FieldNode>,
    /// Optional explicit relative `.nom` path; defaults to `<sanitized_title>.nom` at vault root.
    pub relative_path: Option<String>,
    /// Requested display title used to derive the `.nom` filename stem when `relative_path` is omitted.
    pub title: String,
}

/// Complete loaded `.nom` entity paired with raw source, Layer 2 validation, links, and index stats.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntityDetail {
    /// Incoming backlinks targeting this entity from across the vault.
    pub backlinks: Vec<BacklinkEntry>,
    /// Decoded canonical Layer 1 `NOM Base 1.0.0` AST.
    pub file: FileNode,
    /// Consistency status of the disposable `SQLite` index after loading or committing this entity.
    pub index_status: IndexHealthStatus,
    /// Outgoing interlinks and field references emitted by this entity with live target resolution.
    pub outgoing_links: Vec<OutgoingLinkEntry>,
    /// Exact UTF-8 `.nom` source text on disk.
    pub raw_nom: String,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision computed over the exact raw file bytes.
    pub revision: String,
    /// Isolated `check_ruleset` authoring errors when `file.entity.directive == "ruleset"`.
    pub ruleset_errors: Vec<CompileError>,
    /// Current aggregate `SQLite` index statistics for the open vault.
    pub stats: IndexStats,
    /// Display title derived from the `.nom` filename stem.
    pub title: String,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report against active plugin rulesets.
    pub validation: ValidationReport,
}

/// Extracted directed link emitted by an entity field or nested block field.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntityLink {
    /// Optional explicit label from an inline `[[...|label]]` link.
    pub label: Option<String>,
    /// Link origin classification (`inline` or `field_ref`).
    pub link_kind: LinkKind,
    /// Optional colon-joined source block path (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Source `<field_name>` containing the link.
    pub source_field: String,
    /// Optional colon-joined target block path inside `target_entity_id`.
    pub target_block_path: Option<String>,
    /// Stable 10-character Base62 `<entity_id>` targeted by this link.
    pub target_entity_id: String,
}

/// Indexed entity metadata summary exposed across vault listings, search, and plugins.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntitySummary {
    /// Number of Top-Level Blocks inside the entity.
    pub block_count: usize,
    /// Root `<entity_directive>` name (for example `document`, `template`, or `<plugin_id>::*`).
    pub directive: String,
    /// Direct Entity Fields stored on the root Entity node in declaration order.
    pub fields: Vec<FieldNode>,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Entity UTC revision timestamp (`NOM-TYPE-001`).
    pub modified: NomUtcTimestamp,
    /// Normalized relative `.nom` path inside the active vault.
    pub relative_path: String,
    /// Display title derived from the `.nom` filename stem.
    pub title_plain: String,
}

/// Aggregate rule-blind `SQLite` index statistics for the active vault.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct IndexStats {
    /// Total indexed block nodes (Top-Level Blocks and Nested Sub-Blocks) across the vault.
    pub block_count: usize,
    /// Total indexed links whose `target_entity_id` does not match any indexed entity.
    pub broken_link_count: usize,
    /// Total indexed Layer-1-valid `.nom` entities in the vault.
    pub entity_count: usize,
    /// Entity counts grouped deterministically by root `<entity_directive>`.
    pub entity_counts_by_directive: BTreeMap<String, usize>,
    /// Current `SQLite` index consistency status at the time these statistics were read.
    pub index_status: IndexHealthStatus,
    /// Total indexed outgoing links (`Inline` and `FieldRef`) across the vault.
    pub link_count: usize,
}

/// Origin classification of an indexed link in `SQLite`.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum LinkKind {
    /// Bare-word field argument typed as `entity_id` or `node_address` in an active ruleset.
    FieldRef,
    /// Inline `[[<node_address>[|<label>]]]` interlink inside a `QuotedString` argument.
    Inline,
}

impl LinkKind {
    /// Returns the canonical lowercase `snake_case` wire and `SQLite` token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FieldRef => "field_ref",
            Self::Inline => "inline",
        }
    }

    /// Parses a stored `SQLite` `link_kind` column into [`LinkKind`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "field_ref" => Some(Self::FieldRef),
            "inline" => Some(Self::Inline),
            _ => None,
        }
    }
}

/// Outgoing interlink or field reference emitted by an entity with live target resolution.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OutgoingLinkEntry {
    /// Optional explicit display label supplied in an inline interlink.
    pub label: Option<String>,
    /// Link origin classification (`inline` or `field_ref`).
    pub link_kind: LinkKind,
    /// Optional colon-joined source block path (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Source `<field_name>` containing the link.
    pub source_field: String,
    /// Optional colon-joined target block path inside `target_entity_id`.
    pub target_block_path: Option<String>,
    /// Target 10-character Base62 `<entity_id>`.
    pub target_entity_id: String,
    /// Resolved relative `.nom` path of the target entity when indexed.
    pub target_relative_path: Option<String>,
    /// Resolved filename-stem display title of the target entity when indexed.
    pub target_title_plain: Option<String>,
}

/// Outcome returned after saving raw `.nom` text directly to an existing vault `.nom` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RawNomSaveResult {
    /// File was saved to disk with Layer 1 syntax or duplicate-ID errors and removed from `SQLite`.
    Invalid {
        /// Structured Layer 1 syntax or duplicate-ID diagnostic with UTF-16 highlight coordinates.
        diagnostic: Box<NomDiagnostic>,
        /// Exact raw `.nom` text written to disk.
        raw_nom: String,
        /// Normalized relative `.nom` file path inside the vault.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` revision of the raw `.nom` bytes written to disk.
        revision: String,
        /// Aggregate `SQLite` index statistics reflecting the updated vault state.
        stats: Box<IndexStats>,
        /// Display title derived from the `.nom` filename stem.
        title: String,
    },
    /// File passed Layer 1 decoding and ID uniqueness, persisted to disk, and updated `SQLite`.
    Valid {
        /// Complete resolved `.nom` entity detail (including non-blocking Layer 2 diagnostics).
        detail: Box<EntityDetail>,
    },
}

/// Complete non-mutating validation snapshot for raw `.nom` source text.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RawNomValidation {
    /// Layer 1 syntax or duplicate-ID diagnostic when Layer 1 validation failed.
    pub diagnostic: Option<NomDiagnostic>,
    /// Isolated `check_ruleset` authoring errors when `entity.directive == "ruleset"`.
    pub ruleset_errors: Vec<CompileError>,
    /// True when Layer 1 decoding and vault entity-ID uniqueness succeeded.
    pub valid: bool,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report when Layer 1 succeeded.
    pub validation: Option<ValidationReport>,
}

/// Formats a sanitized summary of the first blocking Layer 2 `Error` diagnostic for [`crate::CoreError::SchemaValidationFailed`].
#[must_use]
pub(crate) fn format_blocking_validation_detail(report: &ValidationReport) -> String {
    if let Some(first) = report
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.severity == DiagnosticSeverity::Error)
    {
        if let Some(field) = &first.field_name {
            return format!(
                "{} at {} field `{}` (line {}): {}",
                first.code.as_str(),
                first.address,
                field,
                first.line,
                first.message
            );
        }
        return format!(
            "{} at {} (line {}): {}",
            first.code.as_str(),
            first.address,
            first.line,
            first.message
        );
    }
    "Validation report exceeded maximum diagnostics limit.".to_owned()
}
