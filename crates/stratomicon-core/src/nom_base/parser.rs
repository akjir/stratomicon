// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `O(N)` `NOM Base 1.0.0` reader enforcing `NOM-LEX-001` through `NOM-VAL-002`.

use std::collections::BTreeSet;

use stratomicon_library::{
    is_valid_block_id, is_valid_directive_name, is_valid_entity_id, NomUtcTimestamp,
};

use crate::nom_base::model::{
    is_forbidden_nom_scalar, ArgumentToken, BlockMember, BlockNode, DeletedBlockRecord, EntityNode,
    FieldNode, FileNode, NomBaseError, NomBaseErrorCode, SourceSpan, MAX_ARGS_PER_STMT,
    MAX_BLOCKS_PER_FILE, MAX_DELETED_RECORDS, MAX_FILE_BYTES, MAX_IDENTIFIER_LENGTH,
    MAX_NESTING_DEPTH, MAX_STMTS_PER_BLOCK, MAX_TOKEN_BYTES, NOM_BASE_VERSION,
};

/// Decoded single physical statement line with 1-based coordinates.
enum ParsedLine {
    /// Blank or `#`-comment-only line.
    Empty,
    /// Closing `}` line.
    CloseBrace { column: usize, line: usize },
    /// Opening block header `<directive> [<arg>...] {`.
    OpenBlock {
        args: Vec<SpannedArg>,
        directive: String,
        directive_column: usize,
        line: usize,
    },
    /// Field statement `<directive> <arg1> [<arg2> ...]`.
    Field {
        args: Vec<SpannedArg>,
        directive: String,
        directive_column: usize,
        line: usize,
    },
}

/// Argument token paired with its 1-based UTF-8 byte column.
struct SpannedArg {
    /// One-based UTF-8 byte column where the token started.
    column: usize,
    /// Lexical argument value.
    token: ArgumentToken,
}

/// Active open container on the parser's explicit nesting stack (`depth` `1..=8`).
enum OpenFrame {
    /// Root Entity body (`depth == 1`).
    Entity {
        blocks: Vec<BlockNode>,
        directive: String,
        fields: Vec<FieldNode>,
        id: String,
        modified: NomUtcTimestamp,
        span: SourceSpan,
        top_block_ids: BTreeSet<String>,
    },
    /// Top-Level Block (`depth == 2`) or Nested Sub-Block (`depth` `3..=8`).
    Block {
        child_block_ids: BTreeSet<String>,
        children: Vec<BlockMember>,
        directive: String,
        id: String,
        modified: Option<NomUtcTimestamp>,
        span: SourceSpan,
    },
    /// Optional trailing `deleted` block (`depth == 1`).
    Deleted {
        records: Vec<DeletedBlockRecord>,
        seen_ids: BTreeSet<String>,
    },
}

/// Stateful single-pass `NOM Base 1.0.0` parser.
struct NomBaseParser {
    /// Decoded trailing `deleted` records once closed.
    deleted: Option<Vec<DeletedBlockRecord>>,
    /// Decoded root Entity once closed.
    entity: Option<EntityNode>,
    /// Live Top-Level Block IDs recorded for disjointness verification against `deleted`.
    entity_top_block_ids: BTreeSet<String>,
    /// Explicit stack of currently open `{ ... }` frames (`len() == depth`).
    frames: Vec<OpenFrame>,
    /// True once Statement 1 (`NOM 1.0.0`) has been accepted.
    has_version_header: bool,
    /// Total live blocks counted across the Entity (`<= MAX_BLOCKS_PER_FILE`).
    total_blocks: usize,
}

impl NomBaseParser {
    /// Creates an empty parser state before scanning Statement 1.
    fn new() -> Self {
        Self {
            deleted: None,
            entity: None,
            entity_top_block_ids: BTreeSet::new(),
            frames: Vec::with_capacity(MAX_NESTING_DEPTH),
            has_version_header: false,
            total_blocks: 0,
        }
    }

    /// Processes one lexed line into the active stack frame.
    fn consume_line(&mut self, parsed_line: ParsedLine) -> Result<(), NomBaseError> {
        if !self.has_version_header {
            return self.consume_version_header(parsed_line);
        }
        match parsed_line {
            ParsedLine::Empty => Ok(()),
            ParsedLine::CloseBrace { line, column } => self.close_frame(line, column),
            ParsedLine::OpenBlock {
                args,
                directive,
                directive_column,
                line,
            } => self.open_block(directive, directive_column, line, &args),
            ParsedLine::Field {
                args,
                directive,
                directive_column,
                line,
            } => self.push_field(directive, directive_column, line, args),
        }
    }

    /// Enforces Statement 1 `NOM 1.0.0` (`NOM-COMPAT-001`).
    fn consume_version_header(&mut self, parsed_line: ParsedLine) -> Result<(), NomBaseError> {
        match parsed_line {
            ParsedLine::Empty => Ok(()),
            ParsedLine::Field {
                args,
                directive,
                directive_column,
                line,
            } => {
                if directive != "NOM" || args.is_empty() {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::MissingVersionHeader,
                        line,
                        directive_column,
                    ));
                }
                let is_exact_v1 = args.len() == 1
                    && matches!(&args[0].token, ArgumentToken::BareWord(v) if v == NOM_BASE_VERSION);
                if !is_exact_v1 {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::UnsupportedVersion,
                        line,
                        args[0].column,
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
            ParsedLine::CloseBrace { column, line } => Err(NomBaseError::new(
                NomBaseErrorCode::MissingVersionHeader,
                line,
                column,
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
        deleted.sort_by(|left, right| left.block_id.as_bytes().cmp(right.block_id.as_bytes()));
        Ok(FileNode {
            deleted,
            entity,
            nom_version: NOM_BASE_VERSION.to_owned(),
        })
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
            OpenFrame::Entity {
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
                    blocks,
                    directive,
                    fields,
                    id,
                    modified,
                    span: Some(span),
                });
            }
            OpenFrame::Deleted { records, .. } => {
                self.deleted = Some(records);
            }
            OpenFrame::Block {
                children,
                directive,
                id,
                modified,
                span,
                ..
            } => {
                let block = BlockNode {
                    children,
                    directive,
                    id,
                    modified,
                    span: Some(span),
                };
                self.attach_closed_block(block, line, column)?;
            }
        }
        Ok(())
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
            OpenFrame::Entity { blocks, .. } => blocks.push(block),
            OpenFrame::Block { children, .. } => children.push(BlockMember::SubBlock(block)),
            OpenFrame::Deleted { .. } => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::InvalidStructure,
                    line,
                    column,
                ));
            }
        }
        Ok(())
    }

    /// Opens an Entity, `deleted`, Top-Level Block, or Nested Sub-Block frame.
    fn open_block(
        &mut self,
        directive: String,
        directive_column: usize,
        line: usize,
        args: &[SpannedArg],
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
            0 => self.open_root_block(directive, directive_column, line, args),
            1 => self.open_depth_one_block(directive, directive_column, line, args),
            _ => self.open_sub_block(directive, directive_column, line, args),
        }
    }

    /// Opens a root-level Entity or trailing `deleted` block (`depth == 0`).
    fn open_root_block(
        &mut self,
        directive: String,
        directive_column: usize,
        line: usize,
        args: &[SpannedArg],
    ) -> Result<(), NomBaseError> {
        if directive == "deleted" {
            if self.entity.is_none() || self.deleted.is_some() {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::InvalidStructure,
                    line,
                    directive_column,
                ));
            }
            if !args.is_empty() {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::InvalidBlockHeader,
                    line,
                    args[0].column,
                ));
            }
            self.frames.push(OpenFrame::Deleted {
                records: Vec::new(),
                seen_ids: BTreeSet::new(),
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
        if args.len() != 2 {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line,
                directive_column,
            ));
        }
        let id = parse_entity_id_arg(&args[0], line)?;
        let modified = parse_timestamp_arg(&args[1], line)?;
        self.frames.push(OpenFrame::Entity {
            blocks: Vec::new(),
            directive,
            fields: Vec::new(),
            id,
            modified,
            span: SourceSpan {
                column: directive_column,
                line,
            },
            top_block_ids: BTreeSet::new(),
        });
        Ok(())
    }

    /// Opens a Top-Level Block inside Entity (`depth == 1`) or rejects nested blocks in `deleted`.
    fn open_depth_one_block(
        &mut self,
        directive: String,
        directive_column: usize,
        line: usize,
        args: &[SpannedArg],
    ) -> Result<(), NomBaseError> {
        let Some(OpenFrame::Entity {
            fields,
            blocks,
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

        if args.len() != 2 {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line,
                directive_column,
            ));
        }
        if fields.len() + blocks.len() >= MAX_STMTS_PER_BLOCK
            || self.total_blocks >= MAX_BLOCKS_PER_FILE
        {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line,
                directive_column,
            ));
        }
        let id = parse_block_id_arg(&args[0], line)?;
        let modified = parse_timestamp_arg(&args[1], line)?;
        if !top_block_ids.insert(id.clone()) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                line,
                args[0].column,
            ));
        }
        self.total_blocks += 1;
        self.frames.push(OpenFrame::Block {
            child_block_ids: BTreeSet::new(),
            children: Vec::new(),
            directive,
            id,
            modified: Some(modified),
            span: SourceSpan {
                column: directive_column,
                line,
            },
        });
        Ok(())
    }

    /// Opens a Nested Sub-Block (`depth` `2..=7`) inside a Block body.
    fn open_sub_block(
        &mut self,
        directive: String,
        directive_column: usize,
        line: usize,
        args: &[SpannedArg],
    ) -> Result<(), NomBaseError> {
        let Some(OpenFrame::Block {
            children,
            child_block_ids,
            ..
        }) = self.frames.last_mut()
        else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                line,
                directive_column,
            ));
        };

        if args.len() != 1 {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line,
                directive_column,
            ));
        }
        if children.len() >= MAX_STMTS_PER_BLOCK || self.total_blocks >= MAX_BLOCKS_PER_FILE {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line,
                directive_column,
            ));
        }
        let id = parse_block_id_arg(&args[0], line)?;
        if !child_block_ids.insert(id.clone()) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::DuplicateIdentifier,
                line,
                args[0].column,
            ));
        }
        self.total_blocks += 1;
        self.frames.push(OpenFrame::Block {
            child_block_ids: BTreeSet::new(),
            children: Vec::new(),
            directive,
            id,
            modified: None,
            span: SourceSpan {
                column: directive_column,
                line,
            },
        });
        Ok(())
    }

    /// Appends a Field statement to the active Entity, Block, or `deleted` frame.
    fn push_field(
        &mut self,
        directive: String,
        directive_column: usize,
        line: usize,
        args: Vec<SpannedArg>,
    ) -> Result<(), NomBaseError> {
        let Some(frame) = self.frames.last_mut() else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidStructure,
                line,
                directive_column,
            ));
        };

        match frame {
            OpenFrame::Deleted { records, seen_ids } => push_deleted_field(
                &self.entity_top_block_ids,
                records,
                seen_ids,
                &directive,
                directive_column,
                line,
                &args,
            ),
            OpenFrame::Entity { fields, blocks, .. } => {
                if !blocks.is_empty() {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::InvalidStructure,
                        line,
                        directive_column,
                    ));
                }
                if args.is_empty() {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::MissingDirectiveArgument,
                        line,
                        directive_column,
                    ));
                }
                if fields.len() + blocks.len() >= MAX_STMTS_PER_BLOCK {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::LimitExceeded,
                        line,
                        directive_column,
                    ));
                }
                let (arguments, argument_spans) = split_spanned_args(args, line);
                fields.push(FieldNode {
                    argument_spans,
                    arguments,
                    name: directive,
                    span: Some(SourceSpan {
                        column: directive_column,
                        line,
                    }),
                });
                Ok(())
            }
            OpenFrame::Block { children, .. } => {
                if args.is_empty() {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::MissingDirectiveArgument,
                        line,
                        directive_column,
                    ));
                }
                if children.len() >= MAX_STMTS_PER_BLOCK {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::LimitExceeded,
                        line,
                        directive_column,
                    ));
                }
                let (arguments, argument_spans) = split_spanned_args(args, line);
                children.push(BlockMember::Field(FieldNode {
                    argument_spans,
                    arguments,
                    name: directive,
                    span: Some(SourceSpan {
                        column: directive_column,
                        line,
                    }),
                }));
                Ok(())
            }
        }
    }
}

/// Appends one validated `block <block_id> <deleted_at_utc>` entry inside trailing `deleted`.
fn push_deleted_field(
    entity_top_block_ids: &BTreeSet<String>,
    records: &mut Vec<DeletedBlockRecord>,
    seen_ids: &mut BTreeSet<String>,
    directive: &str,
    directive_column: usize,
    line: usize,
    args: &[SpannedArg],
) -> Result<(), NomBaseError> {
    if directive != "block" {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidStructure,
            line,
            directive_column,
        ));
    }
    if args.is_empty() {
        return Err(NomBaseError::new(
            NomBaseErrorCode::MissingDirectiveArgument,
            line,
            directive_column,
        ));
    }
    if args.len() != 2 {
        return Err(NomBaseError::new(
            NomBaseErrorCode::UnexpectedToken,
            line,
            directive_column,
        ));
    }
    if records.len() >= MAX_DELETED_RECORDS {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line,
            directive_column,
        ));
    }
    let block_id = parse_block_id_arg(&args[0], line)?;
    let deleted_at = parse_timestamp_arg(&args[1], line)?;
    if entity_top_block_ids.contains(&block_id) || !seen_ids.insert(block_id.clone()) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::DuplicateIdentifier,
            line,
            args[0].column,
        ));
    }
    records.push(DeletedBlockRecord {
        block_id,
        deleted_at,
    });
    Ok(())
}

/// Parses raw UTF-8 bytes of a `NOM Base 1.0.0` file in a single `O(N)` pass.
///
/// # Errors
///
/// Returns [`NomBaseError`] with normative Appendix A.1 code and 1-based `(line, column)`.
pub(crate) fn parse_nom_base(input: &[u8]) -> Result<FileNode, NomBaseError> {
    if input.len() > MAX_FILE_BYTES {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    let text = match std::str::from_utf8(input) {
        Ok(valid) => valid,
        Err(utf8_error) => {
            let (line, column) = line_column_at_byte(input, utf8_error.valid_up_to());
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line,
                column,
            ));
        }
    };
    parse_nom_base_str(text)
}

/// Parses a UTF-8 `&str` containing a `NOM Base 1.0.0` file in a single `O(N)` pass.
///
/// # Errors
///
/// Returns [`NomBaseError`] with normative Appendix A.1 code and 1-based `(line, column)`.
pub(crate) fn parse_nom_base_str(input: &str) -> Result<FileNode, NomBaseError> {
    if input.len() > MAX_FILE_BYTES {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }

    let bytes = input.as_bytes();
    let mut cursor: usize = 0;
    let mut line_number: usize = 1;
    let mut parser = NomBaseParser::new();

    while cursor < bytes.len() {
        let (line_slice, next_cursor, ended_with_newline) = slice_physical_line(input, cursor);
        let parsed = lex_physical_line(line_slice, line_number)?;
        parser.consume_line(parsed)?;
        cursor = next_cursor;
        if ended_with_newline {
            line_number += 1;
        }
    }

    let eof_column = if bytes.is_empty() || bytes.ends_with(b"\n") {
        1
    } else {
        let last_nl = bytes.iter().rposition(|&b| b == b'\n');
        match last_nl {
            Some(pos) => bytes.len() - pos,
            None => bytes.len() + 1,
        }
    };
    parser.finish(line_number, eof_column)
}

/// Computes 1-based `(line, column)` for a byte offset inside a partially valid UTF-8 buffer.
fn line_column_at_byte(bytes: &[u8], offset: usize) -> (usize, usize) {
    let prefix = &bytes[..offset.min(bytes.len())];
    let mut line: usize = 1;
    let mut column: usize = 1;
    for &byte in prefix {
        if byte == b'\n' {
            line += 1;
            column = 1;
        } else {
            column += 1;
        }
    }
    (line, column)
}

/// Extracts the current physical line ending at `\n`, `\r\n`, or `EOF`, leaving standalone `\r` for lexing.
fn slice_physical_line(input: &str, start: usize) -> (&str, usize, bool) {
    let bytes = input.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        match bytes[index] {
            b'\n' => return (&input[start..index], index + 1, true),
            b'\r' => {
                if bytes.get(index + 1) == Some(&b'\n') {
                    return (&input[start..index], index + 2, true);
                }
                return (&input[start..=index], index + 1, false);
            }
            _ => index += 1,
        }
    }
    (&input[start..], bytes.len(), false)
}

/// Lexes a single physical line (without line terminator) into a [`ParsedLine`].
fn lex_physical_line(line: &str, line_number: usize) -> Result<ParsedLine, NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = skip_horizontal_ws(bytes, 0);
    if index >= bytes.len() {
        return Ok(ParsedLine::Empty);
    }

    match bytes[index] {
        b'#' => {
            validate_comment_tail(line, index, line_number)?;
            return Ok(ParsedLine::Empty);
        }
        b'}' => {
            let column = index + 1;
            validate_trailing_ws_and_comment(line, index + 1, line_number)?;
            return Ok(ParsedLine::CloseBrace {
                column,
                line: line_number,
            });
        }
        b'{' | b'"' => {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidDirectiveName,
                line_number,
                index + 1,
            ));
        }
        b'\r' => {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        byte if byte >= 0x80 || !(0x21..=0x7E).contains(&byte) => {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        _ => {}
    }

    let directive_start = index;
    let (directive, after_directive) = scan_directive_name(line, directive_start, line_number)?;
    index = after_directive;

    if index < bytes.len() && bytes[index] == b'{' {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidBlockHeader,
            line_number,
            index + 1,
        ));
    }

    let (args, is_open_block) = scan_statement_tail(line, index, line_number)?;
    if is_open_block {
        Ok(ParsedLine::OpenBlock {
            args,
            directive,
            directive_column: directive_start + 1,
            line: line_number,
        })
    } else {
        Ok(ParsedLine::Field {
            args,
            directive,
            directive_column: directive_start + 1,
            line: line_number,
        })
    }
}

/// Scans and validates the leading `<directive_name>` token of a statement line.
fn scan_directive_name(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        let byte = bytes[index];
        if matches!(byte, b' ' | b'\t' | b'#' | b'{') {
            break;
        }
        if matches!(byte, b'"' | b'}') || byte >= 0x80 || !(0x21..=0x7E).contains(&byte) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        index += 1;
    }

    let word = &line[start..index];
    if word.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line_number,
            start + 1,
        ));
    }
    if !is_valid_directive_name(word) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidDirectiveName,
            line_number,
            start + 1,
        ));
    }
    Ok((word.to_owned(), index))
}

/// Scans argument tokens after `<directive_name>` up to optional `{`, `#`, or end of line.
fn scan_statement_tail(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(Vec<SpannedArg>, bool), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    let mut args = Vec::new();

    while index < bytes.len() {
        let before_ws = index;
        index = skip_horizontal_ws(bytes, index);
        if index >= bytes.len() {
            break;
        }
        match bytes[index] {
            b'#' => {
                validate_comment_tail(line, index, line_number)?;
                return Ok((args, false));
            }
            b'{' => {
                if index == before_ws {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::InvalidBlockHeader,
                        line_number,
                        index + 1,
                    ));
                }
                validate_trailing_ws_and_comment(line, index + 1, line_number)?;
                return Ok((args, true));
            }
            b'}' => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnexpectedToken,
                    line_number,
                    index + 1,
                ));
            }
            b'"' => {
                if index == before_ws {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::UnexpectedToken,
                        line_number,
                        index + 1,
                    ));
                }
                if args.len() >= MAX_ARGS_PER_STMT {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::LimitExceeded,
                        line_number,
                        index + 1,
                    ));
                }
                let (decoded, next) = scan_quoted_string(line, index, line_number)?;
                args.push(SpannedArg {
                    column: index + 1,
                    token: ArgumentToken::QuotedString(decoded),
                });
                index = next;
            }
            byte if (0x21..=0x7E).contains(&byte) => {
                if args.len() >= MAX_ARGS_PER_STMT {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::LimitExceeded,
                        line_number,
                        index + 1,
                    ));
                }
                let (word, next) = scan_bare_word(line, index, line_number)?;
                args.push(SpannedArg {
                    column: index + 1,
                    token: ArgumentToken::BareWord(word),
                });
                index = next;
            }
            _ => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnexpectedToken,
                    line_number,
                    index + 1,
                ));
            }
        }
    }

    Ok((args, false))
}

/// Scans one `BareWord` token, validating `MAX_TOKEN_BYTES` and forbidden attached quotes or controls.
fn scan_bare_word(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        let byte = bytes[index];
        if matches!(byte, b' ' | b'\t' | b'#') {
            break;
        }
        if byte == b'{' {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line_number,
                index + 1,
            ));
        }
        if matches!(byte, b'"' | b'}') || byte >= 0x80 || !(0x21..=0x7E).contains(&byte) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        index += 1;
        if index - start > MAX_TOKEN_BYTES {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line_number,
                start + 1,
            ));
        }
    }
    Ok((line[start..index].to_owned(), index))
}

/// Scans one double-quoted string `"..."`, decoding exact 5 escapes and enforcing `NOM-LEX-001`.
fn scan_quoted_string(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let mut decoded = String::new();
    let mut chars = line[start + 1..].char_indices();

    while let Some((rel_idx, scalar)) = chars.next() {
        let abs_idx = start + 1 + rel_idx;
        if abs_idx - start + scalar.len_utf8() > MAX_TOKEN_BYTES {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line_number,
                start + 1,
            ));
        }
        match scalar {
            '"' => {
                let after_quote = abs_idx + 1;
                if let Some(&next_byte) = line.as_bytes().get(after_quote) {
                    if !matches!(next_byte, b' ' | b'\t' | b'#') {
                        return Err(NomBaseError::new(
                            NomBaseErrorCode::UnexpectedToken,
                            line_number,
                            after_quote + 1,
                        ));
                    }
                }
                return Ok((decoded, after_quote));
            }
            '\r' | '\n' => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnterminatedString,
                    line_number,
                    abs_idx + 1,
                ));
            }
            '\\' => {
                let Some((esc_rel, escaped)) = chars.next() else {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::UnterminatedString,
                        line_number,
                        line.len() + 1,
                    ));
                };
                let esc_abs = start + 1 + esc_rel;
                if esc_abs - start + escaped.len_utf8() > MAX_TOKEN_BYTES {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::LimitExceeded,
                        line_number,
                        start + 1,
                    ));
                }
                let mapped = decode_escape_char(escaped, line_number, abs_idx + 1, esc_abs + 1)?;
                decoded.push(mapped);
            }
            other if is_forbidden_nom_scalar(other) => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnexpectedToken,
                    line_number,
                    abs_idx + 1,
                ));
            }
            other => decoded.push(other),
        }
    }

    Err(NomBaseError::new(
        NomBaseErrorCode::UnterminatedString,
        line_number,
        line.len() + 1,
    ))
}

/// Decodes one escape character following `\` inside a `NOM Base 1.0.0` double-quoted string.
fn decode_escape_char(
    escaped: char,
    line_number: usize,
    backslash_col: usize,
    escaped_col: usize,
) -> Result<char, NomBaseError> {
    match escaped {
        '"' => Ok('"'),
        '\\' => Ok('\\'),
        'n' => Ok('\n'),
        'r' => Ok('\r'),
        't' => Ok('\t'),
        '\r' | '\n' => Err(NomBaseError::new(
            NomBaseErrorCode::UnterminatedString,
            line_number,
            escaped_col,
        )),
        _ => Err(NomBaseError::new(
            NomBaseErrorCode::InvalidEscapeSequence,
            line_number,
            backslash_col,
        )),
    }
}

/// Validates that only horizontal whitespace and an optional `#` comment follow `{` or `}`.
fn validate_trailing_ws_and_comment(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(), NomBaseError> {
    let bytes = line.as_bytes();
    let index = skip_horizontal_ws(bytes, start);
    if index >= bytes.len() {
        return Ok(());
    }
    if bytes[index] == b'#' {
        return validate_comment_tail(line, index, line_number);
    }
    Err(NomBaseError::new(
        NomBaseErrorCode::UnexpectedToken,
        line_number,
        index + 1,
    ))
}

/// Validates every scalar inside a `#` comment against `NOM-LEX-001` and standalone `CR`.
fn validate_comment_tail(
    line: &str,
    hash_index: usize,
    line_number: usize,
) -> Result<(), NomBaseError> {
    for (rel_idx, scalar) in line[hash_index..].char_indices() {
        if scalar == '\r' || is_forbidden_nom_scalar(scalar) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                hash_index + rel_idx + 1,
            ));
        }
    }
    Ok(())
}

/// Advances past ASCII spaces (`0x20`) and horizontal tabs (`0x09`).
fn skip_horizontal_ws(bytes: &[u8], mut index: usize) -> usize {
    while index < bytes.len() && matches!(bytes[index], b' ' | b'\t') {
        index += 1;
    }
    index
}

/// Parses an unquoted 10-char Base62 `<entity_id>` header argument.
fn parse_entity_id_arg(arg: &SpannedArg, line: usize) -> Result<String, NomBaseError> {
    let ArgumentToken::BareWord(raw) = &arg.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            arg.column,
        ));
    };
    if !is_valid_entity_id(raw) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            arg.column,
        ));
    }
    Ok(raw.clone())
}

/// Parses an unquoted safe-ASCII `<block_id>` header or `deleted` argument.
fn parse_block_id_arg(arg: &SpannedArg, line: usize) -> Result<String, NomBaseError> {
    let ArgumentToken::BareWord(raw) = &arg.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            arg.column,
        ));
    };
    if raw.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line,
            arg.column,
        ));
    }
    if !is_valid_block_id(raw) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            arg.column,
        ));
    }
    Ok(raw.clone())
}

/// Parses an unquoted strict 20-byte `NOM-TYPE-001` UTC timestamp argument.
fn parse_timestamp_arg(arg: &SpannedArg, line: usize) -> Result<NomUtcTimestamp, NomBaseError> {
    let ArgumentToken::BareWord(raw) = &arg.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidTimestamp,
            line,
            arg.column,
        ));
    };
    NomUtcTimestamp::parse_strict(raw)
        .ok_or_else(|| NomBaseError::new(NomBaseErrorCode::InvalidTimestamp, line, arg.column))
}

/// Splits parsed [`SpannedArg`] items into parallel argument tokens and 1-based source spans.
fn split_spanned_args(args: Vec<SpannedArg>, line: usize) -> (Vec<ArgumentToken>, Vec<SourceSpan>) {
    let mut tokens = Vec::with_capacity(args.len());
    let mut spans = Vec::with_capacity(args.len());
    for item in args {
        tokens.push(item.token);
        spans.push(SourceSpan {
            column: item.column,
            line,
        });
    }
    (tokens, spans)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nom_base::serializer::serialize_nom_base;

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

        let reserialized = serialize_nom_base(&parsed).expect("canonical serialize");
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
            serialize_nom_base(&parsed_messy).expect("serialize messy"),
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
            let err = parse_nom_base_str(case).expect_err("forbidden scalar must fail");
            assert_eq!(err.code, NomBaseErrorCode::UnexpectedToken);
        }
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
            let err = parse_nom_base_str(source)
                .expect_err(&format!("expected {expected:?} for `{source}`"));
            assert_eq!(err.code, expected, "wrong code for `{source}`");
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
        let err = parse_nom_base_str(&invalid_depth_9).expect_err("depth 9 must exceed limit");
        assert_eq!(err.code, NomBaseErrorCode::LimitExceeded);
    }

    #[test]
    fn records_one_based_source_spans_without_affecting_structural_equality() {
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
            BlockMember::SubBlock(sub) => Some(sub),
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
}
