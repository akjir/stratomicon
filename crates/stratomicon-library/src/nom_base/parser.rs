// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `O(N)` `NOM Base 1.0.0` AST parser enforcing `NOM-LEX-001` through `NOM-VAL-002`.

use std::collections::{BTreeMap, HashSet};

use crate::nom_base::lexer::{self, LexedArgument, LexerScratch, ParsedLine};
use crate::nom_base::model::{
    self, BlockMember, BlockNode, DeletedBlockRecord, EntityNode, FieldNode, FileNode,
    NomBaseError, NomBaseErrorCode, SourceSpan, MAX_BLOCKS_PER_FILE, MAX_DELETED_RECORDS,
    MAX_FILE_BYTES, MAX_HEADER_ATTRS, MAX_NESTING_DEPTH, MAX_STMTS_PER_BLOCK, NOM_BASE_VERSION,
};
use crate::NomUtcTimestamp;

/// Maximum sibling list size checked linearly without allocating a `HashSet` or cloning IDs.
const SMALL_SIBLING_LINEAR_LIMIT: usize = 8;

/// Read-only view of closed Entity Top-Level Block IDs used for `deleted` disjointness checks.
#[derive(Clone, Copy)]
enum EntityBlockIdsRef<'a> {
    /// Borrowed directly from `EntityNode::blocks` when the entity stayed below the spill threshold.
    BorrowedBlocks(&'a [BlockNode]),
    /// Pre-populated `HashSet` retained from entities that spilled past [`SMALL_SIBLING_LINEAR_LIMIT`].
    Hashed(&'a HashSet<String>),
}

impl EntityBlockIdsRef<'_> {
    /// Returns true when `block_id` matches a live Top-Level Block on the closed Entity.
    fn contains(&self, block_id: &str) -> bool {
        match self {
            Self::BorrowedBlocks(blocks) => blocks.iter().any(|block| block.id == block_id),
            Self::Hashed(id_set) => id_set.contains(block_id),
        }
    }
}

/// Stateful single-pass `NOM Base 1.0.0` parser.
struct NomBaseParser<'a> {
    /// Decoded trailing `deleted` records once closed.
    deleted: Option<Vec<DeletedBlockRecord>>,
    /// Decoded root Entity once closed.
    entity: Option<EntityNode>,
    /// Spilled Top-Level Block ID set retained for `O(1)` `deleted` disjointness on large entities.
    entity_top_block_ids: Option<HashSet<String>>,
    /// Explicit stack of currently open `{ ... }` frames (`len() == depth`).
    frames: Vec<OpenFrame>,
    /// True once Statement 1 (`NOM 1.0.0`) has been accepted.
    has_version_header: bool,
    /// Reusable per-line argument token and span buffers borrowed from the input slice.
    lexer_scratch: LexerScratch<'a>,
    /// Total live blocks counted across the Entity (`<= MAX_BLOCKS_PER_FILE`).
    total_blocks: usize,
}

impl<'a> NomBaseParser<'a> {
    /// Creates an empty parser state before scanning Statement 1.
    fn new() -> Self {
        Self {
            deleted: None,
            entity: None,
            entity_top_block_ids: None,
            frames: Vec::with_capacity(MAX_NESTING_DEPTH),
            has_version_header: false,
            lexer_scratch: LexerScratch::new(),
            total_blocks: 0,
        }
    }

    /// Attaches a closed Block to its enclosing Entity or parent Block.
    fn attach_closed_block(
        &mut self,
        block: BlockNode,
        line: usize,
        column: usize,
    ) -> Result<(), NomBaseError> {
        let Some(parent) = self.frames.last_mut() else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                line,
                column,
            ));
        };
        match parent {
            OpenFrame::Block { children, .. } => children.push(BlockMember::SubBlock(block)),
            OpenFrame::Deleted { .. } => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::InvalidStructure,
                    line,
                    column,
                ));
            }
            OpenFrame::Entity { blocks, .. } => blocks.push(block),
        }
        Ok(())
    }

    /// Closes the innermost `{ ... }` frame on `}`.
    fn close_frame(&mut self, line: usize, column: usize) -> Result<(), NomBaseError> {
        let Some(frame) = self.frames.pop() else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                line,
                column,
            ));
        };
        match frame {
            OpenFrame::Block {
                attributes,
                children,
                directive,
                id,
                modified,
                span,
                ..
            } => {
                let block = BlockNode {
                    attributes,
                    children,
                    directive,
                    id,
                    modified,
                    span: Some(span),
                };
                self.attach_closed_block(block, line, column)?;
            }
            OpenFrame::Deleted { records, .. } => {
                self.deleted = Some(records);
            }
            OpenFrame::Entity {
                attributes,
                blocks,
                directive,
                fields,
                id,
                modified,
                span,
                top_block_ids,
            } => {
                self.entity_top_block_ids = top_block_ids;
                self.entity = Some(EntityNode {
                    attributes,
                    blocks,
                    directive,
                    fields,
                    id,
                    modified,
                    span: Some(span),
                });
            }
        }
        Ok(())
    }

    /// Processes one lexed line into the active stack frame using tokens in `self.lexer_scratch`.
    fn consume_line(&mut self, parsed_line: ParsedLine<'a>) -> Result<(), NomBaseError> {
        if !self.has_version_header {
            return self.consume_version_header(parsed_line);
        }
        match parsed_line {
            ParsedLine::CloseBrace { column, line } => self.close_frame(line, column),
            ParsedLine::Empty => Ok(()),
            ParsedLine::Field {
                directive,
                directive_column,
                line,
            } => self.push_field(directive, directive_column, line),
            ParsedLine::OpenBlock {
                directive,
                directive_column,
                line,
            } => self.open_block(directive, directive_column, line),
        }
    }

    /// Enforces Statement 1 `NOM 1.0.0` (`NOM-COMPAT-001`) with zero heap allocations.
    fn consume_version_header(&mut self, parsed_line: ParsedLine<'a>) -> Result<(), NomBaseError> {
        match parsed_line {
            ParsedLine::CloseBrace { column, line } => Err(NomBaseError::new(
                NomBaseErrorCode::MissingVersionHeader,
                line,
                column,
            )),
            ParsedLine::Empty => Ok(()),
            ParsedLine::Field {
                directive,
                directive_column,
                line,
            } => {
                let Some(first_argument) = self.lexer_scratch.tokens.first() else {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::MissingVersionHeader,
                        line,
                        directive_column,
                    ));
                };
                if directive != "NOM" {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::MissingVersionHeader,
                        line,
                        directive_column,
                    ));
                }
                let first_column = self
                    .lexer_scratch
                    .spans
                    .first()
                    .map_or(directive_column, |span| span.column);
                let is_exact_version_one = self.lexer_scratch.tokens.len() == 1
                    && matches!(
                        first_argument,
                        LexedArgument::BareWord(version) if *version == NOM_BASE_VERSION
                    );
                if !is_exact_version_one {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::UnsupportedVersion,
                        line,
                        first_column,
                    ));
                }
                self.has_version_header = true;
                Ok(())
            }
            ParsedLine::OpenBlock {
                directive_column,
                line,
                ..
            } => Err(NomBaseError::new(
                NomBaseErrorCode::MissingVersionHeader,
                line,
                directive_column,
            )),
        }
    }

    /// Finalizes parsing at `EOF` and produces the normalized [`FileNode`].
    fn finish(self, eof_line: usize, eof_column: usize) -> Result<FileNode, NomBaseError> {
        if !self.has_version_header {
            return Err(NomBaseError::new(
                NomBaseErrorCode::MissingVersionHeader,
                eof_line,
                eof_column,
            ));
        }
        if !self.frames.is_empty() {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnclosedBlock,
                eof_line,
                eof_column,
            ));
        }
        let Some(entity) = self.entity else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                eof_line,
                eof_column,
            ));
        };
        let mut deleted = self.deleted.unwrap_or_default();
        deleted.sort_unstable_by(|left, right| {
            left.block_id.as_bytes().cmp(right.block_id.as_bytes())
        });
        Ok(FileNode {
            deleted,
            entity,
            nom_version: NOM_BASE_VERSION.to_owned(),
        })
    }

    /// Opens an Entity, `deleted`, Top-Level Block, or Nested Sub-Block frame.
    fn open_block(
        &mut self,
        directive: &'a str,
        directive_column: usize,
        line: usize,
    ) -> Result<(), NomBaseError> {
        let depth = self.frames.len();
        if depth >= MAX_NESTING_DEPTH {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line,
                directive_column,
            ));
        }

        match depth {
            0 => self.open_root_block(directive, directive_column, line),
            1 => self.open_depth_one_block(directive, directive_column, line),
            _ => self.open_sub_block(directive, directive_column, line),
        }
    }

    /// Opens a Top-Level Block inside Entity (`depth == 1`) or rejects nested blocks in `deleted`.
    fn open_depth_one_block(
        &mut self,
        directive: &'a str,
        directive_column: usize,
        line: usize,
    ) -> Result<(), NomBaseError> {
        let Some(OpenFrame::Entity {
            blocks,
            fields,
            top_block_ids,
            ..
        }) = self.frames.last_mut()
        else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                line,
                directive_column,
            ));
        };

        let (
            Some(block_id_token),
            Some(modified_token),
            Some(&block_id_span),
            Some(&modified_span),
        ) = (
            self.lexer_scratch.tokens.first(),
            self.lexer_scratch.tokens.get(1),
            self.lexer_scratch.spans.first(),
            self.lexer_scratch.spans.get(1),
        )
        else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line,
                directive_column,
            ));
        };
        if fields.len().saturating_add(blocks.len()) >= MAX_STMTS_PER_BLOCK
            || self.total_blocks >= MAX_BLOCKS_PER_FILE
        {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line,
                directive_column,
            ));
        }
        let id = lexer::parse_block_id_argument(block_id_token, block_id_span)?;
        let modified = lexer::parse_timestamp_argument(modified_token, modified_span)?;
        let attr_tokens = self.lexer_scratch.tokens.get(2..).unwrap_or_default();
        let attr_spans = self.lexer_scratch.spans.get(2..).unwrap_or_default();
        let attributes = parse_header_attributes(attr_tokens, attr_spans)?;
        check_unique_top_block_id(blocks, top_block_ids, id, block_id_span)?;
        self.total_blocks += 1;
        self.frames.push(OpenFrame::Block {
            attributes,
            child_block_count: 0,
            child_block_ids: None,
            children: Vec::new(),
            directive: directive.to_owned(),
            id: id.to_owned(),
            modified: Some(modified),
            span: SourceSpan {
                column: directive_column,
                line,
            },
        });
        Ok(())
    }

    /// Opens a root-level Entity or trailing `deleted` block (`depth == 0`).
    fn open_root_block(
        &mut self,
        directive: &'a str,
        directive_column: usize,
        line: usize,
    ) -> Result<(), NomBaseError> {
        if directive == "deleted" {
            if self.entity.is_none() || self.deleted.is_some() {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::InvalidStructure,
                    line,
                    directive_column,
                ));
            }
            if let Some(first_span) = self.lexer_scratch.spans.first() {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::InvalidBlockHeader,
                    first_span.line,
                    first_span.column,
                ));
            }
            self.frames.push(OpenFrame::Deleted {
                records: Vec::new(),
                seen_ids: None,
            });
            return Ok(());
        }

        if self.entity.is_some() {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                line,
                directive_column,
            ));
        }
        let (
            Some(entity_id_token),
            Some(modified_token),
            Some(&entity_id_span),
            Some(&modified_span),
        ) = (
            self.lexer_scratch.tokens.first(),
            self.lexer_scratch.tokens.get(1),
            self.lexer_scratch.spans.first(),
            self.lexer_scratch.spans.get(1),
        )
        else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line,
                directive_column,
            ));
        };
        let id = lexer::parse_entity_id_argument(entity_id_token, entity_id_span)?;
        let modified = lexer::parse_timestamp_argument(modified_token, modified_span)?;
        let attr_tokens = self.lexer_scratch.tokens.get(2..).unwrap_or_default();
        let attr_spans = self.lexer_scratch.spans.get(2..).unwrap_or_default();
        let attributes = parse_header_attributes(attr_tokens, attr_spans)?;
        self.frames.push(OpenFrame::Entity {
            attributes,
            blocks: Vec::new(),
            directive: directive.to_owned(),
            fields: Vec::new(),
            id: id.to_owned(),
            modified,
            span: SourceSpan {
                column: directive_column,
                line,
            },
            top_block_ids: None,
        });
        Ok(())
    }

    /// Opens a Nested Sub-Block (`depth` `2..=7`) inside a Block body.
    fn open_sub_block(
        &mut self,
        directive: &'a str,
        directive_column: usize,
        line: usize,
    ) -> Result<(), NomBaseError> {
        let Some(OpenFrame::Block {
            child_block_count,
            child_block_ids,
            children,
            ..
        }) = self.frames.last_mut()
        else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                line,
                directive_column,
            ));
        };

        if self.lexer_scratch.tokens.len() != 1 {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line,
                directive_column,
            ));
        }
        let Some(block_id_token) = self.lexer_scratch.tokens.first() else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line,
                directive_column,
            ));
        };
        let block_id_span = self
            .lexer_scratch
            .spans
            .first()
            .copied()
            .unwrap_or(SourceSpan {
                column: directive_column,
                line,
            });
        if children.len() >= MAX_STMTS_PER_BLOCK || self.total_blocks >= MAX_BLOCKS_PER_FILE {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line,
                directive_column,
            ));
        }
        let id = lexer::parse_block_id_argument(block_id_token, block_id_span)?;
        check_unique_child_block_id(
            children,
            *child_block_count,
            child_block_ids,
            id,
            block_id_span,
        )?;
        *child_block_count += 1;
        self.total_blocks += 1;
        self.frames.push(OpenFrame::Block {
            attributes: BTreeMap::new(),
            child_block_count: 0,
            child_block_ids: None,
            children: Vec::new(),
            directive: directive.to_owned(),
            id: id.to_owned(),
            modified: None,
            span: SourceSpan {
                column: directive_column,
                line,
            },
        });
        Ok(())
    }

    /// Lexes one physical line into `self.lexer_scratch` and dispatches it into the active frame.
    fn parse_line(&mut self, line_bytes: &'a [u8], line_number: usize) -> Result<(), NomBaseError> {
        let parsed = lexer::lex_physical_line(line_bytes, line_number, &mut self.lexer_scratch)?;
        self.consume_line(parsed)
    }

    /// Appends a Field statement to the active Entity, Block, or `deleted` frame.
    fn push_field(
        &mut self,
        directive: &'a str,
        directive_column: usize,
        line: usize,
    ) -> Result<(), NomBaseError> {
        let Some(frame) = self.frames.last_mut() else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                line,
                directive_column,
            ));
        };

        match frame {
            OpenFrame::Block { children, .. } => {
                let field = build_field_node(
                    directive,
                    directive_column,
                    line,
                    &mut self.lexer_scratch,
                    children.len(),
                )?;
                children.push(BlockMember::Field(field));
                Ok(())
            }
            OpenFrame::Deleted { records, seen_ids } => {
                let live_top_ids = match self.entity_top_block_ids.as_ref() {
                    Some(id_set) => EntityBlockIdsRef::Hashed(id_set),
                    None => EntityBlockIdsRef::BorrowedBlocks(
                        self.entity
                            .as_ref()
                            .map_or(&[], |entity| entity.blocks.as_slice()),
                    ),
                };
                push_deleted_field(
                    live_top_ids,
                    records,
                    seen_ids,
                    directive,
                    SourceSpan {
                        column: directive_column,
                        line,
                    },
                    &self.lexer_scratch,
                )
            }
            OpenFrame::Entity { blocks, fields, .. } => {
                if !blocks.is_empty() {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::InvalidStructure,
                        line,
                        directive_column,
                    ));
                }
                let existing = fields.len().saturating_add(blocks.len());
                let field = build_field_node(
                    directive,
                    directive_column,
                    line,
                    &mut self.lexer_scratch,
                    existing,
                )?;
                fields.push(field);
                Ok(())
            }
        }
    }
}

/// Active open container on the parser's explicit nesting stack (`depth` `1..=8`).
enum OpenFrame {
    /// Top-Level Block (`depth == 2`) or Nested Sub-Block (`depth` `3..=8`).
    Block {
        attributes: BTreeMap<String, String>,
        child_block_count: usize,
        child_block_ids: Option<HashSet<String>>,
        children: Vec<BlockMember>,
        directive: String,
        id: String,
        modified: Option<NomUtcTimestamp>,
        span: SourceSpan,
    },
    /// Optional trailing `deleted` block (`depth == 1`).
    Deleted {
        records: Vec<DeletedBlockRecord>,
        seen_ids: Option<HashSet<String>>,
    },
    /// Root Entity body (`depth == 1`).
    Entity {
        attributes: BTreeMap<String, String>,
        blocks: Vec<BlockNode>,
        directive: String,
        fields: Vec<FieldNode>,
        id: String,
        modified: NomUtcTimestamp,
        span: SourceSpan,
        top_block_ids: Option<HashSet<String>>,
    },
}

/// Parses raw UTF-8 bytes of a `NOM Base 1.0.0` file in a single `O(N)` pass.
///
/// Validates UTF-8, lexical rules, and `NOM-VAL-002` bounds incrementally as bytes and tokens are
/// scanned so every invalid byte, token, bound, or statement fails at the earliest coordinate
/// (`NOM-VAL-001`).
///
/// # Errors
///
/// Returns [`NomBaseError`] with normative Appendix A.1 code and 1-based `(line, column)`.
pub fn parse_nom_base(input: &[u8]) -> Result<FileNode, NomBaseError> {
    if input.len() > MAX_FILE_BYTES {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }

    let mut cursor: usize = 0;
    let mut line_number: usize = 1;
    let mut eof_column: usize = 1;
    let mut parser = NomBaseParser::new();

    while cursor < input.len() {
        let (line_bytes, next_cursor, ended_with_newline) =
            lexer::slice_physical_line_bytes(input, cursor);
        parser.parse_line(line_bytes, line_number)?;
        cursor = next_cursor;
        if ended_with_newline {
            line_number += 1;
            eof_column = 1;
        } else {
            eof_column = line_bytes.len() + 1;
        }
    }

    parser.finish(line_number, eof_column)
}

/// Parses a UTF-8 `&str` containing a `NOM Base 1.0.0` file in a single `O(N)` pass.
///
/// # Errors
///
/// Returns [`NomBaseError`] with normative Appendix A.1 code and 1-based `(line, column)`.
pub fn parse_nom_base_str(input: &str) -> Result<FileNode, NomBaseError> {
    parse_nom_base(input.as_bytes())
}

/// Validates field arity and statement count bounds, materializing [`FieldNode`] token and span
/// vectors with exact `Vec::with_capacity(exact_len)` sizing from reusable `scratch`.
fn build_field_node(
    directive: &str,
    directive_column: usize,
    line: usize,
    scratch: &mut LexerScratch<'_>,
    existing_statements: usize,
) -> Result<FieldNode, NomBaseError> {
    let exact_len = scratch.tokens.len();
    if exact_len == 0 {
        return Err(NomBaseError::new(
            NomBaseErrorCode::MissingDirectiveArgument,
            line,
            directive_column,
        ));
    }
    if existing_statements >= MAX_STMTS_PER_BLOCK {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line,
            directive_column,
        ));
    }
    let mut arguments = Vec::with_capacity(exact_len);
    for token in scratch.tokens.drain(..) {
        arguments.push(token.into_argument_token());
    }
    let mut argument_spans = Vec::with_capacity(exact_len);
    argument_spans.extend_from_slice(&scratch.spans);
    Ok(FieldNode {
        argument_spans,
        arguments,
        name: directive.to_owned(),
        span: Some(SourceSpan {
            column: directive_column,
            line,
        }),
    })
}

/// Checks sibling uniqueness for a Nested Sub-Block ID, scanning `children` linearly up to
/// [`SMALL_SIBLING_LINEAR_LIMIT`] and lazily spilling to a `HashSet` above that bound.
fn check_unique_child_block_id(
    children: &[BlockMember],
    child_block_count: usize,
    child_block_ids: &mut Option<HashSet<String>>,
    id: &str,
    span: SourceSpan,
) -> Result<(), NomBaseError> {
    if child_block_count == 0 {
        return Ok(());
    }
    if let Some(id_set) = child_block_ids.as_mut() {
        if !id_set.insert(id.to_owned()) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                span.line,
                span.column,
            ));
        }
        return Ok(());
    }
    if children.len() <= SMALL_SIBLING_LINEAR_LIMIT {
        let duplicate = children
            .iter()
            .any(|member| matches!(member, BlockMember::SubBlock(existing) if existing.id == id));
        if duplicate {
            return Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                span.line,
                span.column,
            ));
        }
        return Ok(());
    }
    let mut id_set = HashSet::with_capacity(child_block_count.saturating_add(1));
    for member in children {
        if let BlockMember::SubBlock(existing) = member {
            id_set.insert(existing.id.clone());
        }
    }
    let inserted = id_set.insert(id.to_owned());
    *child_block_ids = Some(id_set);
    if !inserted {
        return Err(NomBaseError::new(
            NomBaseErrorCode::DuplicateIdentifier,
            span.line,
            span.column,
        ));
    }
    Ok(())
}

/// Checks uniqueness for a `deleted` tombstone ID, scanning `records` linearly up to
/// [`SMALL_SIBLING_LINEAR_LIMIT`] and lazily spilling to a `HashSet` above that bound.
fn check_unique_deleted_block_id(
    records: &[DeletedBlockRecord],
    seen_ids: &mut Option<HashSet<String>>,
    block_id: &str,
    span: SourceSpan,
) -> Result<(), NomBaseError> {
    if let Some(id_set) = seen_ids.as_mut() {
        if !id_set.insert(block_id.to_owned()) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                span.line,
                span.column,
            ));
        }
        return Ok(());
    }
    if records.len() <= SMALL_SIBLING_LINEAR_LIMIT {
        if records.iter().any(|record| record.block_id == block_id) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                span.line,
                span.column,
            ));
        }
        return Ok(());
    }
    let mut id_set = HashSet::with_capacity(records.len().saturating_add(1));
    for record in records {
        id_set.insert(record.block_id.clone());
    }
    let inserted = id_set.insert(block_id.to_owned());
    *seen_ids = Some(id_set);
    if !inserted {
        return Err(NomBaseError::new(
            NomBaseErrorCode::DuplicateIdentifier,
            span.line,
            span.column,
        ));
    }
    Ok(())
}

/// Checks sibling uniqueness for a Top-Level Block ID, scanning `blocks` linearly up to
/// [`SMALL_SIBLING_LINEAR_LIMIT`] and lazily spilling to a `HashSet` above that bound.
fn check_unique_top_block_id(
    blocks: &[BlockNode],
    top_block_ids: &mut Option<HashSet<String>>,
    id: &str,
    span: SourceSpan,
) -> Result<(), NomBaseError> {
    if let Some(id_set) = top_block_ids.as_mut() {
        if !id_set.insert(id.to_owned()) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                span.line,
                span.column,
            ));
        }
        return Ok(());
    }
    if blocks.len() <= SMALL_SIBLING_LINEAR_LIMIT {
        if blocks.iter().any(|existing| existing.id == id) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                span.line,
                span.column,
            ));
        }
        return Ok(());
    }
    let mut id_set = HashSet::with_capacity(blocks.len().saturating_add(1));
    for existing in blocks {
        id_set.insert(existing.id.clone());
    }
    let inserted = id_set.insert(id.to_owned());
    *top_block_ids = Some(id_set);
    if !inserted {
        return Err(NomBaseError::new(
            NomBaseErrorCode::DuplicateIdentifier,
            span.line,
            span.column,
        ));
    }
    Ok(())
}

/// Parses `0..=MAX_HEADER_ATTRS` optional `<attr-key>=<attr-value>` header attributes on an
/// Entity or Top-Level Block header, enforcing `MAX_HEADER_ATTRS` before allocating element `N + 1`.
fn parse_header_attributes(
    tokens: &[LexedArgument<'_>],
    spans: &[SourceSpan],
) -> Result<BTreeMap<String, String>, NomBaseError> {
    let mut attributes = BTreeMap::new();
    for (token, &span) in tokens.iter().zip(spans.iter()) {
        if attributes.len() >= MAX_HEADER_ATTRS {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                span.line,
                span.column,
            ));
        }
        let LexedArgument::BareWord(raw) = token else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                span.line,
                span.column,
            ));
        };
        let (key, value) = model::parse_header_attr_token(raw)
            .map_err(|code| NomBaseError::new(code, span.line, span.column))?;
        if attributes.contains_key(key) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                span.line,
                span.column,
            ));
        }
        attributes.insert(key.to_owned(), value.to_owned());
    }
    Ok(attributes)
}

/// Appends one validated `block <block_id> <deleted_at_utc>` entry inside trailing `deleted`.
fn push_deleted_field(
    live_top_ids: EntityBlockIdsRef<'_>,
    records: &mut Vec<DeletedBlockRecord>,
    seen_ids: &mut Option<HashSet<String>>,
    directive: &str,
    directive_span: SourceSpan,
    scratch: &LexerScratch<'_>,
) -> Result<(), NomBaseError> {
    if directive != "block" {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidStructure,
            directive_span.line,
            directive_span.column,
        ));
    }
    if scratch.tokens.is_empty() {
        return Err(NomBaseError::new(
            NomBaseErrorCode::MissingDirectiveArgument,
            directive_span.line,
            directive_span.column,
        ));
    }
    let ([block_id_token, deleted_at_token], [block_id_span, deleted_at_span]) =
        (scratch.tokens.as_slice(), scratch.spans.as_slice())
    else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::UnexpectedToken,
            directive_span.line,
            directive_span.column,
        ));
    };
    if records.len() >= MAX_DELETED_RECORDS {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            directive_span.line,
            directive_span.column,
        ));
    }
    let block_id = lexer::parse_block_id_argument(block_id_token, *block_id_span)?;
    let deleted_at = lexer::parse_timestamp_argument(deleted_at_token, *deleted_at_span)?;
    if live_top_ids.contains(block_id) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::DuplicateIdentifier,
            block_id_span.line,
            block_id_span.column,
        ));
    }
    check_unique_deleted_block_id(records, seen_ids, block_id, *block_id_span)?;
    records.push(DeletedBlockRecord {
        block_id: block_id.to_owned(),
        deleted_at,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::iter;

    use crate::nom_base::model::{MAX_IDENTIFIER_LENGTH, MAX_TOKEN_BYTES};
    use crate::nom_base::serializer;

    use super::*;

    #[test]
    fn parses_canonical_appendix_b_example_and_roundtrips_byte_identically() {
        let canonical = concat!(
            "NOM 1.0.0\n",
            "\n",
            "entity_type 8jKaCdOkD2 2026-12-05T12:10:00Z {\n",
            "    version 1.0.0\n",
            "    category \"reference\"\n",
            "\n",
            "    block_type intro 2026-12-05T11:30:00Z {\n",
            "        text \"First Top-Level Block.\"\n",
            "        comment c1 {\n",
            "            author \"Alice\"\n",
            "            created 2026-12-05T11:30:00Z\n",
            "            body \"Any body Field name belongs to Layer 2.\"\n",
            "        }\n",
            "    }\n",
            "\n",
            "    block_type 4x9p2m 2026-12-05T12:00:00Z {\n",
            "        ref 8jKaCdOkD2:intro:c1\n",
            "    }\n",
            "}\n",
            "\n",
            "deleted {\n",
            "    block 7pQr9m 2026-12-05T12:08:00Z\n",
            "    block old-block 2026-12-05T12:10:00Z\n",
            "}\n",
        );

        let parsed = parse_nom_base_str(canonical).expect("valid NOM 1.0.0");
        assert_eq!(parsed.nom_version, "1.0.0");
        assert_eq!(parsed.entity.directive, "entity_type");
        assert_eq!(parsed.entity.id, "8jKaCdOkD2");
        assert_eq!(parsed.entity.fields.len(), 2);
        assert_eq!(parsed.entity.blocks.len(), 2);
        assert_eq!(parsed.deleted.len(), 2);

        let reserialized = serializer::serialize_nom_base(&parsed).expect("canonical serialize");
        assert_eq!(reserialized, canonical);
    }

    #[test]
    fn normalizes_crlf_comments_tabs_and_unsorted_deleted_entries_to_equal_models() {
        let messy = concat!(
            "# leading comment\r\n",
            "\r\n",
            "  NOM\t1.0.0#inline comment\r\n",
            "entity_type 8jKaCdOkD2 2026-12-05T12:00:00Z { # open\r\n",
            "\tlabel \"a\tb\"\r\n",
            "}\r\n",
            "deleted {\r\n",
            "    block z-old 2026-12-05T11:00:00Z\r\n",
            "    block a-old 2026-12-05T11:05:00Z\r\n",
            "}",
        );
        let clean = concat!(
            "NOM 1.0.0\n\n",
            "entity_type 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
            "    label \"a\\tb\"\n",
            "}\n\n",
            "deleted {\n",
            "    block a-old 2026-12-05T11:05:00Z\n",
            "    block z-old 2026-12-05T11:00:00Z\n",
            "}\n",
        );

        let parsed_messy = parse_nom_base_str(messy).expect("messy valid");
        let parsed_clean = parse_nom_base_str(clean).expect("clean valid");
        assert_eq!(parsed_messy, parsed_clean);
        assert_eq!(
            serializer::serialize_nom_base(&parsed_messy).expect("serialize messy"),
            clean
        );
    }

    #[test]
    fn accepts_directional_marks_and_rejects_bidi_overrides_bom_and_controls() {
        let with_marks = "NOM 1.0.0\n\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    text \"a\u{200E}b\u{200F}c\u{061C}\"\n}\n";
        let parsed = parse_nom_base_str(with_marks).expect("directional marks valid");
        assert_eq!(
            parsed.entity.fields[0].arguments[0].as_str(),
            "a\u{200E}b\u{200F}c\u{061C}"
        );

        let invalid_cases = [
            "\u{FEFF}NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\n",
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"bad\u{202E}bidi\"\n}\n",
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"bad\u{2066}iso\"\n}\n",
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"bad\x00nul\"\n}\n",
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"bad\u{0085}c1\"\n}\n",
            "NOM 1.0.0\r# standalone CR\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\n",
        ];
        for case in invalid_cases {
            let error = parse_nom_base_str(case).expect_err("forbidden scalar must fail");
            assert_eq!(error.code, NomBaseErrorCode::UnexpectedToken);
        }
    }

    #[test]
    fn decodes_escape_free_and_escaped_quoted_strings_and_enforces_token_limits() {
        let source = concat!(
            "NOM 1.0.0\n\n",
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
            "    empty \"\"\n",
            "    clean \"Übersicht 日本語 plain text\"\n",
            "    escaped \"\\\"\\\\\\n\\r\\t\"\n",
            "    mixed \"head\\nmid\\\"tail\\\\end\"\n",
            "    multibyte \"ä\\n日本\\\"\u{10348}\"\n",
            "}\n",
        );
        let parsed = parse_nom_base_str(source).expect("valid quoted variants");
        assert_eq!(parsed.entity.fields[0].arguments[0].as_str(), "");
        assert_eq!(
            parsed.entity.fields[1].arguments[0].as_str(),
            "Übersicht 日本語 plain text"
        );
        assert_eq!(parsed.entity.fields[2].arguments[0].as_str(), "\"\\\n\r\t");
        assert_eq!(
            parsed.entity.fields[3].arguments[0].as_str(),
            "head\nmid\"tail\\end"
        );
        assert_eq!(
            parsed.entity.fields[4].arguments[0].as_str(),
            "ä\n日本\"\u{10348}"
        );

        let exact_limit_quoted = format!(
            "NOM 1.0.0\n\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z {{\n    payload \"{}\"\n}}\n",
            "x".repeat(MAX_TOKEN_BYTES - 2)
        );
        assert!(parse_nom_base_str(&exact_limit_quoted).is_ok());

        let over_limit_quoted = format!(
            "NOM 1.0.0\n\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z {{\n    payload \"{}\"\n}}\n",
            "x".repeat(MAX_TOKEN_BYTES - 1)
        );
        let error = parse_nom_base_str(&over_limit_quoted).expect_err("overlong quoted token");
        assert_eq!(error.code, NomBaseErrorCode::LimitExceeded);
    }

    #[test]
    fn enforces_every_normative_base_error_code_deterministically() {
        let cases = [
            ("", NomBaseErrorCode::MissingVersionHeader),
            ("nom 1.0.0\n", NomBaseErrorCode::MissingVersionHeader),
            ("NOM\n", NomBaseErrorCode::MissingVersionHeader),
            ("NOM 2.0.0\n", NomBaseErrorCode::UnsupportedVersion),
            ("NOM \"1.0.0\"\n", NomBaseErrorCode::UnsupportedVersion),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"unterminated\n}\n",
                NomBaseErrorCode::UnterminatedString,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"bad\\x\"\n}\n",
                NomBaseErrorCode::InvalidEscapeSequence,
            ),
            (
                "NOM 1.0.0\n7bad 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\n",
                NomBaseErrorCode::InvalidDirectiveName,
            ),
            (
                "NOM 1.0.0\nns:bad 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\n",
                NomBaseErrorCode::InvalidDirectiveName,
            ),
            (
                "NOM 1.0.0\nns:: 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\n",
                NomBaseErrorCode::InvalidDirectiveName,
            ),
            (
                "NOM 1.0.0\n::bad 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\n",
                NomBaseErrorCode::InvalidDirectiveName,
            ),
            (
                "NOM 1.0.0\na::b::c 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\n",
                NomBaseErrorCode::InvalidDirectiveName,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z{\n}\n",
                NomBaseErrorCode::InvalidBlockHeader,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 {\n}\n",
                NomBaseErrorCode::InvalidBlockHeader,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    b id 2026-12-05T12:00:00Z {\n    }\n    late_field 1\n}\n",
                NomBaseErrorCode::InvalidStructure,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
                NomBaseErrorCode::UnclosedBlock,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    empty_field\n}\n",
                NomBaseErrorCode::MissingDirectiveArgument,
            ),
            (
                "NOM 1.0.0\nentity bad_id 2026-12-05T12:00:00Z {\n}\n",
                NomBaseErrorCode::InvalidIdentifier,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-02-29T12:00:00Z {\n}\n",
                NomBaseErrorCode::InvalidTimestamp,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    b same 2026-12-05T12:00:00Z {\n    }\n    c same 2026-12-05T12:00:00Z {\n    }\n}\n",
                NomBaseErrorCode::DuplicateIdentifier,
            ),
            (
                "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    b same 2026-12-05T12:00:00Z {\n    }\n}\ndeleted {\n    block same 2026-12-05T12:00:00Z\n}\n",
                NomBaseErrorCode::DuplicateIdentifier,
            ),
        ];

        for (source, expected) in cases {
            let error = parse_nom_base_str(source)
                .expect_err(&format!("expected {expected:?} for `{source}`"));
            assert_eq!(error.code, expected, "wrong code for `{source}`");
        }
    }

    #[test]
    fn enforces_max_nesting_depth_8_boundary() {
        let valid_depth_8 = concat!(
            "NOM 1.0.0\n",
            "e 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
            "    b1 id1 2026-12-05T12:00:00Z {\n",
            "        b2 id2 {\n",
            "            b3 id3 {\n",
            "                b4 id4 {\n",
            "                    b5 id5 {\n",
            "                        b6 id6 {\n",
            "                            b7 id7 {\n",
            "                                ok 1\n",
            "                            }\n",
            "                        }\n",
            "                    }\n",
            "                }\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        assert!(parse_nom_base_str(valid_depth_8).is_ok());

        let invalid_depth_9 = valid_depth_8.replace(
            "                                ok 1\n",
            "                                b8 id8 {\n                                }\n",
        );
        let error = parse_nom_base_str(&invalid_depth_9).expect_err("depth 9 must exceed limit");
        assert_eq!(error.code, NomBaseErrorCode::LimitExceeded);
    }

    #[test]
    fn records_one_based_source_spans_without_affecting_structural_equality() {
        let source = concat!(
            "NOM 1.0.0\n",
            "\n",
            "task-tracker::task 8jKaCdOkD2 2026-12-05T12:10:00Z {\n",
            "    acme::meta \"alpha\" beta\n",
            "\n",
            "    app-media::image intro 2026-12-05T11:30:00Z {\n",
            "        src \"images/pic.png\"\n",
            "        sub_block item {\n",
            "            flag true\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let parsed_qualified = parse_nom_base_str(source).expect("qualified :: directives parse");
        assert_eq!(parsed_qualified.entity.directive, "task-tracker::task");
        assert_eq!(parsed_qualified.entity.fields[0].name, "acme::meta");
        assert_eq!(
            parsed_qualified.entity.blocks[0].directive,
            "app-media::image"
        );
        let serialized_qualified =
            crate::nom_base::serializer::serialize_nom_base(&parsed_qualified)
                .expect("qualified :: directives serialize");
        assert_eq!(serialized_qualified, source);

        let source = concat!(
            "NOM 1.0.0\n",
            "\n",
            "entity_type 8jKaCdOkD2 2026-12-05T12:10:00Z {\n",
            "    labels \"alpha\" beta\n",
            "    block_type intro 2026-12-05T11:30:00Z {\n",
            "        sub_block item {\n",
            "            flag true\n",
            "        }\n",
            "    }\n",
            "}\n",
        );

        let parsed = parse_nom_base_str(source).expect("valid spanned NOM 1.0.0");
        assert_eq!(parsed.entity.location(), SourceSpan { column: 1, line: 3 });

        let labels = &parsed.entity.fields[0];
        assert_eq!(labels.location(), SourceSpan { column: 5, line: 4 });
        assert_eq!(
            labels.argument_location(0),
            SourceSpan {
                column: 12,
                line: 4
            }
        );
        assert_eq!(
            labels.argument_location(1),
            SourceSpan {
                column: 20,
                line: 4
            }
        );

        let block = &parsed.entity.blocks[0];
        assert_eq!(block.location(), SourceSpan { column: 5, line: 5 });

        let sub_block = match &block.children[0] {
            BlockMember::SubBlock(sub_block) => Some(sub_block),
            BlockMember::Field(_) => None,
        }
        .expect("expected sub-block");
        assert_eq!(sub_block.location(), SourceSpan { column: 9, line: 6 });

        let flag_field = match &sub_block.children[0] {
            BlockMember::Field(field) => Some(field),
            BlockMember::SubBlock(_) => None,
        }
        .expect("expected field");
        assert_eq!(
            flag_field.location(),
            SourceSpan {
                column: 13,
                line: 7
            }
        );
        assert_eq!(
            flag_field.argument_location(0),
            SourceSpan {
                column: 18,
                line: 7
            }
        );

        let spanless = FieldNode {
            argument_spans: Vec::new(),
            arguments: labels.arguments.clone(),
            name: labels.name.clone(),
            span: None,
        };
        assert_eq!(spanless, *labels, "NOM-MODEL-003 ignores source spans");
        assert_eq!(spanless.location(), SourceSpan::ORIGIN);
        assert_eq!(spanless.argument_location(0), SourceSpan::ORIGIN);
    }

    #[test]
    fn parse_nom_base_fails_at_earliest_line_before_later_invalid_utf8() {
        assert_eq!(
            parse_nom_base(b"NOM 2.0.0\n\xFF"),
            Err(NomBaseError::new(
                NomBaseErrorCode::UnsupportedVersion,
                1,
                5
            ))
        );
        assert_eq!(
            parse_nom_base(b"\xEF\xBB\xBFNOM 1.0.0\n\xFF"),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 1, 1))
        );
        assert_eq!(
            parse_nom_base(b"NOM 1.0.0\nentity bad_id 2026-12-05T12:00:00Z {\n}\n\xFF"),
            Err(NomBaseError::new(NomBaseErrorCode::InvalidIdentifier, 2, 8))
        );
        assert_eq!(
            parse_nom_base(b"NOM 1.0.0\r\xFF"),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 1, 10))
        );
        assert_eq!(
            parse_nom_base(b"NOM 1.0.0\r\n# valid\r\n  \xFF"),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 3, 3))
        );
        assert_eq!(
            parse_nom_base(b"# \xC3\xA4\xFF\n"),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 1, 5))
        );
    }

    #[test]
    fn parse_nom_base_fails_at_earliest_invalid_byte_token_or_bound_on_same_line() {
        assert_eq!(
            parse_nom_base(b"\xEF\xBB\xBFNOM 1.0.0 # \xFF\n"),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 1, 1))
        );
        assert_eq!(
            parse_nom_base(b"NOM 1.0.0\x00\xFF\n"),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 1, 10))
        );
        assert_eq!(
            parse_nom_base(
                b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"bad\\x\" # \xFF\n}\n"
            ),
            Err(NomBaseError::new(
                NomBaseErrorCode::InvalidEscapeSequence,
                3,
                11
            ))
        );
        assert_eq!(
            parse_nom_base(
                b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"ok\x00\xFF\"\n}\n"
            ),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 3, 10))
        );
        assert_eq!(
            parse_nom_base(
                b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"ok\xE2\x80\xAE\xFF\"\n}\n"
            ),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 3, 10))
        );
        assert_eq!(
            parse_nom_base(b"NOM 1.0.0 # \x00\xFF\n"),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 1, 13))
        );
        assert_eq!(
            parse_nom_base(b"NOM 1.0.0 # \xEF\xBB\xBF\xFF\n"),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 1, 13))
        );
        assert_eq!(
            parse_nom_base(
                b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"a\\\xFF\"\n}\n"
            ),
            Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 3, 10))
        );

        let mut oversized =
            b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"".to_vec();
        oversized.extend(iter::repeat_n(b'a', MAX_TOKEN_BYTES));
        oversized.extend_from_slice(b"\xFF\"\n}\n");
        assert_eq!(
            parse_nom_base(&oversized),
            Err(NomBaseError::new(NomBaseErrorCode::LimitExceeded, 3, 7))
        );

        let mut exact_overflow_before_bad_utf8 =
            b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"".to_vec();
        exact_overflow_before_bad_utf8.extend(iter::repeat_n(b'a', MAX_TOKEN_BYTES - 1));
        exact_overflow_before_bad_utf8.extend_from_slice(b"\xFF\"\n}\n");
        assert_eq!(
            parse_nom_base(&exact_overflow_before_bad_utf8),
            Err(NomBaseError::new(NomBaseErrorCode::LimitExceeded, 3, 7))
        );

        let mut bad_utf8_at_last_allowed_byte =
            b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"".to_vec();
        bad_utf8_at_last_allowed_byte.extend(iter::repeat_n(b'a', MAX_TOKEN_BYTES - 2));
        bad_utf8_at_last_allowed_byte.extend_from_slice(b"\xFF\"\n}\n");
        assert_eq!(
            parse_nom_base(&bad_utf8_at_last_allowed_byte),
            Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                3,
                7 + MAX_TOKEN_BYTES - 1
            ))
        );

        let mut multibyte_overflow =
            b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    t \"".to_vec();
        multibyte_overflow.extend(iter::repeat_n(b'a', MAX_TOKEN_BYTES - 2));
        multibyte_overflow.extend_from_slice(b"\xC3\xA4\"\n}\n");
        assert_eq!(
            parse_nom_base(&multibyte_overflow),
            Err(NomBaseError::new(NomBaseErrorCode::LimitExceeded, 3, 7))
        );

        for invalid_utf8_comment in [
            b"# \xC3\x20\n".as_slice(),
            b"# \xC0\xAF\n".as_slice(),
            b"# \xED\xA0\x80\n".as_slice(),
            b"# \xF4\x90\x80\x80\n".as_slice(),
            b"# \xE2\x82".as_slice(),
        ] {
            assert_eq!(
                parse_nom_base(invalid_utf8_comment),
                Err(NomBaseError::new(NomBaseErrorCode::UnexpectedToken, 1, 3)),
                "expected invalid UTF-8 failure at column 3 for `{invalid_utf8_comment:?}`"
            );
        }
    }

    #[test]
    fn scan_directive_name_enforces_max_identifier_length_before_later_delimiters() {
        let exact_valid = format!(
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {{\n    {} 1\n}}\n",
            "a".repeat(MAX_IDENTIFIER_LENGTH)
        );
        assert!(
            parse_nom_base_str(&exact_valid).is_ok(),
            "64-byte directive name must be accepted"
        );

        let exact_then_close_brace = format!(
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {{\n    {}}}\n}}\n",
            "a".repeat(MAX_IDENTIFIER_LENGTH)
        );
        assert_eq!(
            parse_nom_base_str(&exact_then_close_brace),
            Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                3,
                5 + MAX_IDENTIFIER_LENGTH
            ))
        );

        let over_identifier = format!(
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {{\n    {}}}\n}}\n",
            "a".repeat(MAX_IDENTIFIER_LENGTH + 1)
        );
        assert_eq!(
            parse_nom_base_str(&over_identifier),
            Err(NomBaseError::new(NomBaseErrorCode::LimitExceeded, 3, 5))
        );

        let over_identifier_quote = format!(
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {{\n    {}\"\n}}\n",
            "a".repeat(MAX_IDENTIFIER_LENGTH + 1)
        );
        assert_eq!(
            parse_nom_base_str(&over_identifier_quote),
            Err(NomBaseError::new(NomBaseErrorCode::LimitExceeded, 3, 5))
        );

        let over_token = format!(
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {{\n    {}}}\n}}\n",
            "a".repeat(MAX_TOKEN_BYTES + 1)
        );
        assert_eq!(
            parse_nom_base_str(&over_token),
            Err(NomBaseError::new(NomBaseErrorCode::LimitExceeded, 3, 5))
        );

        let mut over_identifier_bad_utf8 =
            b"NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    ".to_vec();
        over_identifier_bad_utf8.extend(iter::repeat_n(b'a', MAX_IDENTIFIER_LENGTH + 1));
        over_identifier_bad_utf8.extend_from_slice(b"\xFF\n}\n");
        assert_eq!(
            parse_nom_base(&over_identifier_bad_utf8),
            Err(NomBaseError::new(NomBaseErrorCode::LimitExceeded, 3, 5))
        );
    }

    #[test]
    fn parses_header_attributes_on_entity_and_top_level_blocks_with_order_independent_equality() {
        let first = concat!(
            "NOM 1.0.0\n\n",
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z ext-kit::mode=v1.2 fixed=all {\n",
            "    doc_spec 0.1.0\n\n",
            "    properties p1 2026-12-05T12:00:00Z z_flag=1 fixed=top {\n",
            "        status \"Open\"\n",
            "        item sub1 {\n",
            "            label \"Nested\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let reordered = concat!(
            "NOM 1.0.0\n\n",
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z fixed=all ext-kit::mode=v1.2 {\n",
            "    doc_spec 0.1.0\n\n",
            "    properties p1 2026-12-05T12:00:00Z fixed=top z_flag=1 {\n",
            "        status \"Open\"\n",
            "        item sub1 {\n",
            "            label \"Nested\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let parsed_first = parse_nom_base_str(first).expect("valid attrs");
        let parsed_reordered = parse_nom_base_str(reordered).expect("reordered attrs");
        assert_eq!(parsed_first, parsed_reordered);
        assert_eq!(
            parsed_first
                .entity
                .attributes
                .get("fixed")
                .map(String::as_str),
            Some("all")
        );
        assert_eq!(
            parsed_first
                .entity
                .attributes
                .get("ext-kit::mode")
                .map(String::as_str),
            Some("v1.2")
        );
        assert_eq!(
            parsed_first.entity.blocks[0]
                .attributes
                .get("fixed")
                .map(String::as_str),
            Some("top")
        );
        assert_eq!(
            parsed_first.entity.blocks[0]
                .attributes
                .get("z_flag")
                .map(String::as_str),
            Some("1")
        );
    }

    #[test]
    fn rejects_invalid_duplicate_oversized_and_sub_block_header_attributes() {
        let invalid_cases = [
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z \"fixed=all\" {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z fixed {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z =all {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z fixed= {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z Fixed=all {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z a:b=1 {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z a::b::c=1 {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z fixed=a=b {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z fixed=a:b {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z fixed=top fixed=bottom {\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    text b1 2026-12-05T12:00:00Z {\n        sub s1 fixed=top {\n        }\n    }\n}\n",
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\ndeleted fixed=all {\n}\n",
        ];
        for source in invalid_cases {
            assert_eq!(
                parse_nom_base_str(source)
                    .expect_err("invalid header attribute must fail")
                    .code,
                NomBaseErrorCode::InvalidBlockHeader,
                "expected InvalidBlockHeader for:\n{source}"
            );
        }

        let exact_max_attrs: String = (0..MAX_HEADER_ATTRS)
            .map(|index| format!("k{index}=v{index}"))
            .collect::<Vec<_>>()
            .join(" ");
        let valid_max = format!(
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z {exact_max_attrs} {{\n}}\n"
        );
        assert_eq!(
            parse_nom_base_str(&valid_max)
                .expect("exact MAX_HEADER_ATTRS must succeed")
                .entity
                .attributes
                .len(),
            MAX_HEADER_ATTRS
        );

        let over_max = format!(
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z {exact_max_attrs} extra=1 {{\n}}\n"
        );
        assert_eq!(
            parse_nom_base_str(&over_max)
                .expect_err("MAX_HEADER_ATTRS + 1 must fail")
                .code,
            NomBaseErrorCode::LimitExceeded
        );

        let over_key = format!(
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z {}=1 {{\n}}\n",
            "a".repeat(MAX_IDENTIFIER_LENGTH + 1)
        );
        assert_eq!(
            parse_nom_base_str(&over_key)
                .expect_err("oversized attr key must fail")
                .code,
            NomBaseErrorCode::LimitExceeded
        );

        let over_val = format!(
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z k={} {{\n}}\n",
            "v".repeat(model::MAX_HEADER_ATTR_VALUE_LENGTH + 1)
        );
        assert_eq!(
            parse_nom_base_str(&over_val)
                .expect_err("oversized attr value must fail")
                .code,
            NomBaseErrorCode::LimitExceeded
        );
    }

    #[test]
    fn duplicate_block_ids_are_rejected_across_small_linear_and_spilled_hashset_regimes() {
        use std::fmt::Write as _;

        // 1. Top-level blocks spilling past SMALL_SIBLING_LINEAR_LIMIT (8) detect duplicates cleanly
        //    and also detect collisions with trailing `deleted` tombstones in both regimes.
        let mut large_valid = String::from("NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n");
        for index in 0..12_usize {
            let _ = write!(
                large_valid,
                "    item b{index:02} 2026-12-05T12:00:00Z {{\n        sub s{index:02} {{\n            v {index}\n        }}\n    }}\n"
            );
        }
        large_valid.push_str("}\ndeleted {\n");
        for index in 0..12_usize {
            let _ = writeln!(large_valid, "    block d{index:02} 2026-12-05T12:00:00Z");
        }
        large_valid.push_str("}\n");

        let parsed = parse_nom_base_str(&large_valid).expect("12 live + 12 deleted blocks valid");
        assert_eq!(parsed.entity.blocks.len(), 12);
        assert_eq!(parsed.deleted.len(), 12);

        // Duplicate top-level block right after the spill threshold (block #11 duplicates b00).
        let mut dup_top_after_spill =
            String::from("NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n");
        for index in 0..10_usize {
            let _ = write!(
                dup_top_after_spill,
                "    item b{index:02} 2026-12-05T12:00:00Z {{\n    }}\n"
            );
        }
        dup_top_after_spill.push_str("    item b00 2026-12-05T12:00:00Z {\n    }\n}\n");
        assert_eq!(
            parse_nom_base_str(&dup_top_after_spill),
            Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                23,
                10
            ))
        );

        // Duplicate nested sub-block crossing the linear-to-HashSet spill threshold (11 sub-blocks).
        let mut dup_sub_after_spill = String::from(
            "NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    list l1 2026-12-05T12:00:00Z {\n",
        );
        for index in 0..10_usize {
            let _ = write!(
                dup_sub_after_spill,
                "        item s{index:02} {{\n        }}\n"
            );
        }
        dup_sub_after_spill.push_str("        item s05 {\n        }\n    }\n}\n");
        assert_eq!(
            parse_nom_base_str(&dup_sub_after_spill),
            Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                24,
                14
            ))
        );

        // Duplicate deleted tombstone crossing the spill threshold AND collision with live block
        // in both small (<= 8, borrowed from entity.blocks) and large (> 8, hashed) entities.
        let mut dup_deleted_after_spill =
            String::from("NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n}\ndeleted {\n");
        for index in 0..10_usize {
            let _ = writeln!(
                dup_deleted_after_spill,
                "    block d{index:02} 2026-12-05T12:00:00Z"
            );
        }
        dup_deleted_after_spill.push_str("    block d00 2026-12-05T12:00:00Z\n}\n");
        assert_eq!(
            parse_nom_base_str(&dup_deleted_after_spill),
            Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                15,
                11
            ))
        );

        let mut large_deleted_collision =
            String::from("NOM 1.0.0\nentity 8jKaCdOkD2 2026-12-05T12:00:00Z {\n");
        for index in 0..10_usize {
            let _ = write!(
                large_deleted_collision,
                "    item b{index:02} 2026-12-05T12:00:00Z {{\n    }}\n"
            );
        }
        large_deleted_collision.push_str("}\ndeleted {\n    block b09 2026-12-05T12:00:00Z\n}\n");
        assert_eq!(
            parse_nom_base_str(&large_deleted_collision),
            Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                25,
                11
            ))
        );
    }

    #[test]
    fn field_node_arguments_and_spans_allocate_exact_capacity_and_roundtrip_identically() {
        let canonical = concat!(
            "NOM 1.0.0\n",
            "\n",
            "document 8jKaCdOkD2 2026-12-05T12:10:00Z fixed=all {\n",
            "    doc_spec 0.5.0\n",
            "    meta \"plain\" \"escaped\\nquote\\\"\" bare_three\n",
            "\n",
            "    text b1 2026-12-05T12:10:00Z mode=compact {\n",
            "        body \"Hello, world!\"\n",
            "        pair key \"value\"\n",
            "    }\n",
            "}\n",
            "\n",
            "deleted {\n",
            "    block old1 2026-12-05T12:00:00Z\n",
            "}\n",
        );
        let parsed = parse_nom_base_str(canonical).expect("valid parse");

        assert_eq!(parsed.entity.fields[0].arguments.len(), 1);
        assert_eq!(parsed.entity.fields[0].arguments.capacity(), 1);
        assert_eq!(parsed.entity.fields[0].argument_spans.capacity(), 1);

        assert_eq!(parsed.entity.fields[1].arguments.len(), 3);
        assert_eq!(parsed.entity.fields[1].arguments.capacity(), 3);
        assert_eq!(parsed.entity.fields[1].argument_spans.capacity(), 3);

        for member in &parsed.entity.blocks[0].children {
            if let BlockMember::Field(field) = member {
                assert_eq!(
                    field.arguments.capacity(),
                    field.arguments.len(),
                    "field `{}` arguments must allocate exact capacity",
                    field.name
                );
                assert_eq!(
                    field.argument_spans.capacity(),
                    field.argument_spans.len(),
                    "field `{}` spans must allocate exact capacity",
                    field.name
                );
            }
        }

        let serialized = serializer::serialize_nom_base(&parsed).expect("serialize");
        assert_eq!(serialized, canonical);
    }
}
