// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared read-only wire DTOs for `STRAT-RULESET 0.5.0` Layer 2 validation reports and authoring
//! compile errors.

use serde::Serialize;
use stratomicon_core::{
    CompileError, DiagnosticSeverity, EntityValidationStatus, ValidationDiagnostic,
    ValidationReport,
};

/// Wire DTO describing one `STRAT-RULESET 0.5.0` authoring or compilation error.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileErrorDto {
    /// Exact Appendix A.1 (`STRAT-RULESET-ERR-001`) error code name.
    pub code: &'static str,
    /// One-based UTF-8 byte column (`1` for registry-level or spanless errors).
    pub column: usize,
    /// One-based physical line number (`1` for registry-level or spanless errors).
    pub line: usize,
    /// Concise factual English error description.
    pub message: String,
    /// Originating Top-Level Rule Block `<block_id>` when applicable.
    pub rule_block_id: Option<String>,
    /// Originating `ruleset` `<entity_id>` when applicable.
    pub ruleset_entity_id: Option<String>,
}

impl From<CompileError> for CompileErrorDto {
    fn from(error: CompileError) -> Self {
        Self {
            code: error.code.as_str(),
            column: error.column,
            line: error.line,
            message: error.message,
            rule_block_id: error.rule_block_id,
            ruleset_entity_id: error.ruleset_entity_id,
        }
    }
}

/// Tagged wire DTO for the top-level entity status of a [`ValidationReportDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum EntityValidationStatusDto {
    /// Target entity matched an active `entity_rule`.
    #[serde(rename_all = "camelCase")]
    Matched {
        /// Originating `entity_rule` `<block_id>`.
        rule_id: String,
        /// Originating active `ruleset` `<entity_id>`.
        ruleset_id: String,
    },
    /// Root entity directive is `ruleset`; authoring diagnostics are reported in `rulesetErrors`.
    MetaRuleset,
    /// No active `entity_rule` matched (`NOM-EXT-001` graceful degradation).
    UnrecognizedEntity,
}

impl From<EntityValidationStatus> for EntityValidationStatusDto {
    fn from(status: EntityValidationStatus) -> Self {
        match status {
            EntityValidationStatus::Matched {
                rule_id,
                ruleset_id,
            } => Self::Matched {
                rule_id,
                ruleset_id,
            },
            EntityValidationStatus::MetaRuleset => Self::MetaRuleset,
            EntityValidationStatus::UnrecognizedEntity => Self::UnrecognizedEntity,
        }
    }
}

/// Wire DTO describing one Layer 2 validation diagnostic (`STRAT-RULESET-015`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationDiagnosticDto {
    /// Canonical `NOM-ADDR-001` address `<entity_id>[:<block_id>]*`.
    pub address: String,
    /// One-based argument index when applicable.
    pub arg_index: Option<usize>,
    /// Exact Appendix A.2 (`STRAT-RULESET-ERR-002`) diagnostic code name.
    pub code: &'static str,
    /// One-based UTF-8 byte column (`1` for spanless in-memory models).
    pub column: usize,
    /// Target `<field_name>` when applicable.
    pub field_name: Option<String>,
    /// One-based physical line number (`1` for spanless in-memory models).
    pub line: usize,
    /// Concise factual English diagnostic message.
    pub message: String,
    /// Originating rule `<block_id>`.
    pub rule_id: String,
    /// Originating active `ruleset` `<entity_id>`.
    pub ruleset_id: String,
    /// Lowercase severity (`"error"` or `"warning"`).
    pub severity: &'static str,
}

impl From<ValidationDiagnostic> for ValidationDiagnosticDto {
    fn from(diagnostic: ValidationDiagnostic) -> Self {
        Self {
            address: diagnostic.address,
            arg_index: diagnostic.arg_index,
            code: diagnostic.code.as_str(),
            column: diagnostic.column,
            field_name: diagnostic.field_name,
            line: diagnostic.line,
            message: diagnostic.message,
            rule_id: diagnostic.rule_id,
            ruleset_id: diagnostic.ruleset_id,
            severity: severity_str(diagnostic.severity),
        }
    }
}

/// Wire DTO describing a complete read-only Layer 2 validation report (`STRAT-RULESET-015`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationReportDto {
    /// Ordered Layer 2 diagnostics (`0..=256`).
    pub diagnostics: Vec<ValidationDiagnosticDto>,
    /// Top-level Entity lookup outcome (`matched`, `meta_ruleset`, or `unrecognized_entity`).
    pub entity_status: EntityValidationStatusDto,
    /// True when any `error`-severity diagnostic exists or `truncated == true`.
    pub has_errors: bool,
    /// True when `entity_status` is `matched`, `has_errors == false`, and `truncated == false`.
    pub is_conformant: bool,
    /// True when additional diagnostics beyond the 256 cap were omitted.
    pub truncated: bool,
}

impl From<ValidationReport> for ValidationReportDto {
    fn from(report: ValidationReport) -> Self {
        let has_errors = report.has_errors();
        let is_conformant = report.is_conformant();
        Self {
            diagnostics: report
                .diagnostics
                .into_iter()
                .map(ValidationDiagnosticDto::from)
                .collect(),
            entity_status: EntityValidationStatusDto::from(report.entity_status),
            has_errors,
            is_conformant,
            truncated: report.truncated,
        }
    }
}

/// Converts [`DiagnosticSeverity`] into its canonical lowercase wire token.
const fn severity_str(severity: DiagnosticSeverity) -> &'static str {
    match severity {
        DiagnosticSeverity::Error => "error",
        DiagnosticSeverity::Warning => "warning",
    }
}
