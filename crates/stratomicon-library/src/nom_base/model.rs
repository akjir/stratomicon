// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Decoded `NOM Base 1.0.0` data model, resource bounds (`NOM-VAL-002`), and error types (`NOM-ERR-001`).

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::identifier;
use crate::NomUtcTimestamp;

/// Maximum tokens following `<directive_name>` on any statement line (`NOM-VAL-002`).
pub const MAX_ARGS_PER_STMT: usize = 64;

/// Maximum total Block nodes inside the Entity (`NOM-VAL-002`).
pub const MAX_BLOCKS_PER_FILE: usize = 4_096;

/// Maximum `block` tombstone entries inside trailing `deleted` (`NOM-VAL-002`).
pub const MAX_DELETED_RECORDS: usize = 4_096;

/// Maximum input or canonical serialized `.nom` file size in UTF-8 bytes (`4 MiB`, `NOM-VAL-002`).
pub const MAX_FILE_BYTES: usize = 4_194_304;

/// Maximum `key=value` header attributes permitted on one Entity or Top-Level Block (`NOM-VAL-002`).
pub const MAX_HEADER_ATTRS: usize = 16;

/// Maximum raw ASCII byte length of a `<header-attr>` value (`1..=64`, `NOM-VAL-002`).
pub const MAX_HEADER_ATTR_VALUE_LENGTH: usize = 64;

/// Maximum raw ASCII byte length of `<directive_name>`, `<block_id>`, or `<attr-key>` (`NOM-VAL-002`).
pub const MAX_IDENTIFIER_LENGTH: usize = 64;

/// Maximum open-brace nesting `depth` (`NOM-VAL-002`).
pub const MAX_NESTING_DEPTH: usize = 8;

/// Maximum direct child statements inside the Entity or any Block (`NOM-VAL-002`).
pub const MAX_STMTS_PER_BLOCK: usize = 2_048;

/// Maximum raw UTF-8 byte length of one bare-word or quoted-string token (`64 KiB`, `NOM-VAL-002`).
pub const MAX_TOKEN_BYTES: usize = 65_536;

/// Exact required `NOM Base` version header token (`NOM-COMPAT-001`).
pub const NOM_BASE_VERSION: &str = "1.0.0";

/// Single Layer 1 Field argument preserving `BareWord` vs. `QuotedString` token form (`NOM-MODEL-003`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ArgumentToken {
    /// Unquoted contiguous printable ASCII token (`0x21..=0x7E` excluding `{`, `}`, `"`, `#`).
    BareWord(String),
    /// Decoded double-quoted UTF-8 string value.
    QuotedString(String),
}

impl ArgumentToken {
    /// Returns the decoded token string content regardless of lexical form.
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::BareWord(raw) | Self::QuotedString(raw) => raw.as_str(),
        }
    }
}

/// Ordered child statement inside a Top-Level Block or Nested Sub-Block (`NOM-MODEL-003`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BlockMember {
    /// Direct single-line Field statement (`<field_name> <arg1> ...`).
    Field(FieldNode),
    /// Nested Sub-Block (`<block_directive> <block_id> { ... }`, `modified == None`).
    SubBlock(BlockNode),
}

/// Decoded Top-Level Block (`modified: Some`) or Nested Sub-Block (`modified: None`) (`NOM-MODEL-003`).
///
/// Structural equality ignores optional source spans per `NOM-MODEL-003`.
#[derive(Clone, Debug)]
pub struct BlockNode {
    /// Sorted unique `key=value` header attributes on Top-Level Blocks (always empty on Nested Sub-Blocks).
    pub attributes: BTreeMap<String, String>,
    /// Ordered child Fields and Nested Sub-Blocks.
    pub children: Vec<BlockMember>,
    /// Case-sensitive `<block_directive>` name.
    pub directive: String,
    /// Sibling-unique safe-ASCII `<block_id>` (`1..=64` bytes).
    pub id: String,
    /// Mandatory UTC revision timestamp on Top-Level Blocks; `None` on Nested Sub-Blocks.
    pub modified: Option<NomUtcTimestamp>,
    /// Optional 1-based UTF-8 byte source coordinate of the block header directive.
    pub span: Option<SourceSpan>,
}

impl BlockNode {
    /// Returns the parsed block header coordinate, or `(1, 1)` for in-memory models.
    #[must_use]
    pub const fn location(&self) -> SourceSpan {
        match self.span {
            Some(span) => span,
            None => SourceSpan::ORIGIN,
        }
    }
}

impl Eq for BlockNode {}

impl PartialEq for BlockNode {
    fn eq(&self, other: &Self) -> bool {
        self.directive == other.directive
            && self.id == other.id
            && self.modified == other.modified
            && self.attributes == other.attributes
            && self.children == other.children
    }
}

/// Single tombstone entry inside trailing root `deleted { ... }` (`NOM-MODEL-003`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeletedBlockRecord {
    /// Tombstoned Top-Level `<block_id>`.
    pub block_id: String,
    /// UTC timestamp when the Top-Level Block was deleted.
    pub deleted_at: NomUtcTimestamp,
}

/// Decoded root Entity node (`depth == 0` header, `depth == 1` body) (`NOM-MODEL-003`).
///
/// Structural equality ignores optional source spans per `NOM-MODEL-003`.
#[derive(Clone, Debug)]
pub struct EntityNode {
    /// Sorted unique `key=value` header attributes (`0..=MAX_HEADER_ATTRS`).
    pub attributes: BTreeMap<String, String>,
    /// Ordered Top-Level Block children.
    pub blocks: Vec<BlockNode>,
    /// Case-sensitive `<entity_directive>` (`!= "deleted"`).
    pub directive: String,
    /// Ordered direct Entity Fields (strictly preceding Top-Level Blocks).
    pub fields: Vec<FieldNode>,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Mandatory Entity UTC revision timestamp.
    pub modified: NomUtcTimestamp,
    /// Optional 1-based UTF-8 byte source coordinate of the Entity header directive.
    pub span: Option<SourceSpan>,
}

impl EntityNode {
    /// Returns the parsed Entity header coordinate, or `(1, 1)` for in-memory models.
    #[must_use]
    pub const fn location(&self) -> SourceSpan {
        match self.span {
            Some(span) => span,
            None => SourceSpan::ORIGIN,
        }
    }
}

impl Eq for EntityNode {}

impl PartialEq for EntityNode {
    fn eq(&self, other: &Self) -> bool {
        self.directive == other.directive
            && self.id == other.id
            && self.modified == other.modified
            && self.attributes == other.attributes
            && self.fields == other.fields
            && self.blocks == other.blocks
    }
}

/// Single-line Field statement `<name> <arg1> [<arg2> ...]` (`NOM-MODEL-003`).
///
/// Structural equality ignores optional source spans per `NOM-MODEL-003`.
#[derive(Clone, Debug)]
pub struct FieldNode {
    /// Optional per-argument 1-based source coordinates (empty for in-memory models).
    pub argument_spans: Vec<SourceSpan>,
    /// Non-empty ordered list of lexical arguments (`1..=64`).
    pub arguments: Vec<ArgumentToken>,
    /// Case-sensitive `<field_name>`.
    pub name: String,
    /// Optional 1-based UTF-8 byte source coordinate of the Field directive name.
    pub span: Option<SourceSpan>,
}

impl FieldNode {
    /// Returns the parsed coordinate of the 0-based `index`-th argument, falling back to the Field or `(1, 1)`.
    #[must_use]
    pub fn argument_location(&self, index: usize) -> SourceSpan {
        self.argument_spans
            .get(index)
            .copied()
            .or(self.span)
            .unwrap_or(SourceSpan::ORIGIN)
    }

    /// Returns the parsed Field statement coordinate, or `(1, 1)` for in-memory models.
    #[must_use]
    pub const fn location(&self) -> SourceSpan {
        match self.span {
            Some(span) => span,
            None => SourceSpan::ORIGIN,
        }
    }
}

impl Eq for FieldNode {}

impl PartialEq for FieldNode {
    fn eq(&self, other: &Self) -> bool {
        self.name == other.name && self.arguments == other.arguments
    }
}

/// Complete decoded `NOM Base 1.0.0` file model (`NOM-MODEL-003`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileNode {
    /// Sorted unique tombstoned Top-Level Block records (empty when omitted or empty).
    pub deleted: Vec<DeletedBlockRecord>,
    /// Single root Entity node.
    pub entity: EntityNode,
    /// Base format version string (exact `"1.0.0"`).
    pub nom_version: String,
}

/// Typed `NOM Base 1.0.0` parse or canonical serialization error with 1-based `(line, column)` (`NOM-VAL-001`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct NomBaseError {
    /// Normative `NOM Base` error code from Appendix A.1.
    pub code: NomBaseErrorCode,
    /// One-based UTF-8 byte offset within `line`.
    pub column: usize,
    /// One-based physical line number.
    pub line: usize,
}

impl NomBaseError {
    /// Constructs a [`NomBaseError`] at explicit 1-based `(line, column)`.
    #[must_use]
    pub const fn new(code: NomBaseErrorCode, line: usize, column: usize) -> Self {
        Self { code, column, line }
    }

    /// Constructs a pre-scan or in-memory serializer [`NomBaseError`] at `(1, 1)`.
    #[must_use]
    pub const fn at_origin(code: NomBaseErrorCode) -> Self {
        Self {
            code,
            column: 1,
            line: 1,
        }
    }
}

impl Display for NomBaseError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        write!(
            formatter,
            "{} at {}:{}",
            self.code.as_str(),
            self.line,
            self.column
        )
    }
}

impl Error for NomBaseError {}

/// Single-file normative `NOM Base 1.0.0` error codes (`NOM-ERR-001`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NomBaseErrorCode {
    /// Duplicate sibling `<block_id>`, duplicate `deleted` entry, or live/tombstone collision.
    DuplicateIdentifier,
    /// Attached `{`, wrong header token count, or mismatched `modified` presence.
    InvalidBlockHeader,
    /// Line starting with `{`, `"`, or malformed leading directive name.
    InvalidDirectiveName,
    /// Unsupported backslash escape outside `\"`, `\\`, `\n`, `\r`, `\t`.
    InvalidEscapeSequence,
    /// Quoted or malformed `<entity_id>` or `<block_id>`.
    InvalidIdentifier,
    /// Structural framing violation (unmatched `}`, missing/extra Entity, direct field after block, etc.).
    InvalidStructure,
    /// Quoted, malformed, or out-of-range `YYYY-MM-DDTHH:MM:SSZ` UTC timestamp.
    InvalidTimestamp,
    /// Any `NOM-VAL-002` resource bound exceeded.
    LimitExceeded,
    /// Standalone Field statement with zero arguments and no opening `{`.
    MissingDirectiveArgument,
    /// Missing or malformed Statement 1 `NOM` header.
    MissingVersionHeader,
    /// `EOF` reached while `depth > 0`.
    UnclosedBlock,
    /// Invalid UTF-8, BOM, forbidden control/BiDi scalar, standalone `CR`, attached `"`, or stray token.
    UnexpectedToken,
    /// Initial `NOM` Field specifies a version other than unquoted `1.0.0` or extra arguments.
    UnsupportedVersion,
    /// Double-quoted string hits raw `\r`, raw `\n`, or `EOF` before closing `"`.
    UnterminatedString,
}

impl NomBaseErrorCode {
    /// Returns the exact normative Appendix A.1 code name.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DuplicateIdentifier => "DuplicateIdentifier",
            Self::InvalidBlockHeader => "InvalidBlockHeader",
            Self::InvalidDirectiveName => "InvalidDirectiveName",
            Self::InvalidEscapeSequence => "InvalidEscapeSequence",
            Self::InvalidIdentifier => "InvalidIdentifier",
            Self::InvalidStructure => "InvalidStructure",
            Self::InvalidTimestamp => "InvalidTimestamp",
            Self::LimitExceeded => "LimitExceeded",
            Self::MissingDirectiveArgument => "MissingDirectiveArgument",
            Self::MissingVersionHeader => "MissingVersionHeader",
            Self::UnclosedBlock => "UnclosedBlock",
            Self::UnexpectedToken => "UnexpectedToken",
            Self::UnsupportedVersion => "UnsupportedVersion",
            Self::UnterminatedString => "UnterminatedString",
        }
    }
}

/// One-based UTF-8 byte source coordinate attached to parsed `NOM Base` AST nodes (`NOM-VAL-001`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SourceSpan {
    /// One-based UTF-8 byte offset within `line`.
    pub column: usize,
    /// One-based physical line number.
    pub line: usize,
}

impl SourceSpan {
    /// Fallback origin coordinate `(1, 1)` for in-memory models without parsed spans.
    pub const ORIGIN: Self = Self { column: 1, line: 1 };
}

/// Returns true when `scalar` is forbidden anywhere in a `NOM Base 1.0.0` byte stream (`NOM-LEX-001`).
#[must_use]
pub const fn is_forbidden_nom_scalar(scalar: char) -> bool {
    let code = scalar as u32;
    matches!(
        code,
        0x0000..=0x0008
            | 0x000B..=0x000C
            | 0x000E..=0x001F
            | 0x007F..=0x009F
            | 0x202A..=0x202E
            | 0x2066..=0x2069
            | 0xFEFF
    )
}

/// Returns true when `raw` is a valid non-empty `NOM Base 1.0.0` `BareWord` token (`NOM-LEX-003`).
#[must_use]
pub fn is_valid_bare_word(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_TOKEN_BYTES {
        return false;
    }
    bytes
        .iter()
        .all(|&byte| (0x21..=0x7E).contains(&byte) && !matches!(byte, b'{' | b'}' | b'"' | b'#'))
}

/// Returns true when `raw` is a valid `NOM Base 1.0.0` `<attr-key>` (`NOM-LEX-003`):
/// `1..=64` ASCII bytes matching `<lower-seg>` or `<lower-seg>::<lower-seg>` (`[a-z][a-z0-9_-]*`).
#[must_use]
pub fn is_valid_header_attr_key(raw: &str) -> bool {
    identifier::is_valid_lowercase_directive(raw)
}

/// Returns true when `raw` is a valid `NOM Base 1.0.0` `<attr-value>` (`NOM-LEX-003`):
/// `1..=64` ASCII bytes matching `[0-9A-Za-z._-]+`.
#[must_use]
pub fn is_valid_header_attr_value(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_HEADER_ATTR_VALUE_LENGTH {
        return false;
    }
    bytes
        .iter()
        .all(|&byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// Splits and validates a raw `BareWord` `<header-attr>` token (`<attr-key>=<attr-value>`),
/// returning `(key, value)` or the normative `NOM-ERR-001` error code.
///
/// # Errors
///
/// Returns [`NomBaseErrorCode::LimitExceeded`] when `<attr-key>` or `<attr-value>` exceeds `64`
/// ASCII bytes, or [`NomBaseErrorCode::InvalidBlockHeader`] on missing `=`, empty side, or invalid
/// characters.
pub fn parse_header_attr_token(raw: &str) -> Result<(&str, &str), NomBaseErrorCode> {
    let Some((key, value)) = raw.split_once('=') else {
        return Err(NomBaseErrorCode::InvalidBlockHeader);
    };
    if key.is_empty() || value.is_empty() {
        return Err(NomBaseErrorCode::InvalidBlockHeader);
    }
    if key.len() > MAX_IDENTIFIER_LENGTH || value.len() > MAX_HEADER_ATTR_VALUE_LENGTH {
        return Err(NomBaseErrorCode::LimitExceeded);
    }
    if !is_valid_header_attr_key(key) || !is_valid_header_attr_value(value) {
        return Err(NomBaseErrorCode::InvalidBlockHeader);
    }
    Ok((key, value))
}
