// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded newline-delimited JSON-RPC 2.0 stdio transport for MCP clients.

use std::io::ErrorKind;

use serde_json::Value as JsonValue;
use tokio::io::{self, AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};

use crate::error::{ServerError, JSONRPC_INVALID_REQUEST};
use crate::mcp::{
    self, build_jsonrpc_error, McpDispatchPlan, McpWireOutcome, MAX_MCP_MESSAGE_BYTES,
};
use crate::state::{run_blocking, ServerState};

/// Initial and steady-state capacity retained by the reusable stdio line scratch buffer.
const INITIAL_STDIO_LINE_CAPACITY: usize = 4096;

/// Outcome of reading one newline-delimited frame under [`MAX_MCP_MESSAGE_BYTES`].
enum BoundedLine {
    Eof,
    Line,
    Oversized,
}

/// Outcome of processing one stdio frame and flushing any JSON-RPC response line.
enum LoopStep {
    Continue,
    Stop,
}

/// Processes newline-delimited JSON-RPC 2.0 MCP messages from `reader` and writes replies to `writer`.
///
/// # Errors
///
/// Returns [`ServerError`] when reading or writing the underlying streams fails with an error
/// other than a clean downstream `BrokenPipe`.
pub async fn run_stdio_loop<R, W>(
    state: &ServerState,
    mut reader: R,
    mut writer: W,
) -> Result<(), ServerError>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut line_buffer = Vec::with_capacity(INITIAL_STDIO_LINE_CAPACITY);
    loop {
        line_buffer.clear();
        let line_kind = read_bounded_line(&mut reader, &mut line_buffer).await?;
        let step = process_bounded_line(state, line_kind, &line_buffer, &mut writer).await?;
        shrink_line_buffer(&mut line_buffer);
        if matches!(step, LoopStep::Stop) {
            return Ok(());
        }
    }
}

/// Runs the MCP stdio loop against process `stdin` and `stdout`.
///
/// # Errors
///
/// Returns [`ServerError`] when stdio I/O fails.
pub async fn run_stdio_server(state: ServerState) -> Result<(), ServerError> {
    eprintln!("[info][mcp] Stratomicon MCP stdio server ready.");
    let stdin = BufReader::new(io::stdin());
    let stdout = io::stdout();
    run_stdio_loop(&state, stdin, stdout).await
}

/// Resolves end-of-stream state after reading zero bytes from `fill_buf`.
const fn finish_eof(output: &[u8], oversized: bool) -> BoundedLine {
    if oversized || output.len() > MAX_MCP_MESSAGE_BYTES {
        BoundedLine::Oversized
    } else if output.is_empty() {
        BoundedLine::Eof
    } else {
        BoundedLine::Line
    }
}

/// Dispatches one bounded stdio frame via the blocking pool and writes any reply line.
async fn process_bounded_line<W>(
    state: &ServerState,
    line_kind: BoundedLine,
    line_buffer: &[u8],
    writer: &mut W,
) -> Result<LoopStep, ServerError>
where
    W: AsyncWrite + Unpin,
{
    match line_kind {
        BoundedLine::Eof => Ok(LoopStep::Stop),
        BoundedLine::Oversized => {
            let error_payload = build_jsonrpc_error(
                None,
                JSONRPC_INVALID_REQUEST,
                "MCP message exceeds maximum permitted byte size.",
                None,
            );
            write_json_line(writer, &error_payload).await
        }
        BoundedLine::Line => {
            if line_buffer.iter().all(u8::is_ascii_whitespace) {
                return Ok(LoopStep::Continue);
            }
            let outcome = match mcp::prepare_mcp_raw_message(line_buffer) {
                McpDispatchPlan::Immediate(immediate) => immediate,
                McpDispatchPlan::Live(live_request) => {
                    let cloned_state = state.clone();
                    run_blocking(move || {
                        Ok(mcp::execute_live_mcp_request(&cloned_state, live_request))
                    })
                    .await?
                }
            };
            match outcome {
                McpWireOutcome::NoResponse => Ok(LoopStep::Continue),
                McpWireOutcome::Response { payload, .. } => write_json_line(writer, &payload).await,
                McpWireOutcome::StaticResult { id, result } => {
                    let mut encoded = mcp::encode_static_jsonrpc_result(&id, result)?;
                    encoded.push(b'\n');
                    write_encoded_line(writer, &encoded).await
                }
            }
        }
    }
}

/// Reads a single newline-delimited frame without allocating past [`MAX_MCP_MESSAGE_BYTES`].
async fn read_bounded_line<R>(
    reader: &mut R,
    output: &mut Vec<u8>,
) -> Result<BoundedLine, ServerError>
where
    R: AsyncBufRead + Unpin,
{
    let mut oversized = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(finish_eof(output, oversized));
        }
        let (consumed, found_newline) = scan_chunk_for_newline(available, output, &mut oversized);
        reader.consume(consumed);
        if found_newline {
            if !oversized && output.last() == Some(&b'\r') {
                output.pop();
            }
            if oversized || output.len() > MAX_MCP_MESSAGE_BYTES {
                output.clear();
                return Ok(BoundedLine::Oversized);
            }
            return Ok(BoundedLine::Line);
        }
    }
}

/// Copies up to the next `\n` from `chunk` into `output`, setting `oversized` when limits are exceeded.
///
/// Permits one extra byte (`MAX_MCP_MESSAGE_BYTES + 1`) until `\n` is observed so a Windows CRLF
/// (`\r\n`) terminator after an exact `MAX_MCP_MESSAGE_BYTES` payload is stripped cleanly.
fn scan_chunk_for_newline(
    chunk: &[u8],
    output: &mut Vec<u8>,
    oversized: &mut bool,
) -> (usize, bool) {
    let (slice, consumed, found_newline) = match chunk.iter().position(|&byte| byte == b'\n') {
        Some(position) => (chunk.get(..position).unwrap_or(chunk), position + 1, true),
        None => (chunk, chunk.len(), false),
    };

    if !*oversized {
        let max_buffered_bytes = MAX_MCP_MESSAGE_BYTES.saturating_add(1);
        let remaining = max_buffered_bytes.saturating_sub(output.len());
        if slice.len() > remaining {
            *oversized = true;
            output.clear();
        } else {
            output.extend_from_slice(slice);
        }
    }

    (consumed, found_newline)
}

/// Shrinks an expanded line scratch buffer back toward [`INITIAL_STDIO_LINE_CAPACITY`] after large frames.
fn shrink_line_buffer(line_buffer: &mut Vec<u8>) {
    line_buffer.clear();
    if line_buffer.capacity() > INITIAL_STDIO_LINE_CAPACITY {
        line_buffer.shrink_to(INITIAL_STDIO_LINE_CAPACITY);
    }
}

/// Writes a newline-terminated JSON byte buffer in one call, treating `BrokenPipe` as clean exit.
async fn write_encoded_line<W>(writer: &mut W, encoded: &[u8]) -> Result<LoopStep, ServerError>
where
    W: AsyncWrite + Unpin,
{
    if let Err(error) = writer.write_all(encoded).await {
        if error.kind() == ErrorKind::BrokenPipe {
            return Ok(LoopStep::Stop);
        }
        return Err(ServerError::Io(error));
    }
    if let Err(error) = writer.flush().await {
        if error.kind() == ErrorKind::BrokenPipe {
            return Ok(LoopStep::Stop);
        }
        return Err(ServerError::Io(error));
    }
    Ok(LoopStep::Continue)
}

/// Serializes `payload` and a trailing `\n` in one write call, treating `BrokenPipe` as clean exit.
async fn write_json_line<W>(writer: &mut W, payload: &JsonValue) -> Result<LoopStep, ServerError>
where
    W: AsyncWrite + Unpin,
{
    let mut encoded = serde_json::to_vec(payload).map_err(|_| ServerError::StateUnavailable)?;
    encoded.push(b'\n');
    write_encoded_line(writer, &encoded).await
}

#[cfg(test)]
mod tests {
    use std::pin::Pin;
    use std::task::{Context, Poll};

    use stratomicon_core::RuntimeMode;

    use super::*;

    struct BrokenPipeWriter;

    impl AsyncWrite for BrokenPipeWriter {
        fn poll_write(
            self: Pin<&mut Self>,
            _context: &mut Context<'_>,
            _bytes: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(Err(std::io::Error::new(
                ErrorKind::BrokenPipe,
                "downstream closed pipe",
            )))
        }

        fn poll_flush(
            self: Pin<&mut Self>,
            _context: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(
            self: Pin<&mut Self>,
            _context: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn stdio_loop_rejects_oversized_line_and_continues_processing() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let mut raw_stream = vec![b'x'; MAX_MCP_MESSAGE_BYTES + 16];
        raw_stream.push(b'\n');
        raw_stream.extend_from_slice(
            br#"{"jsonrpc":"2.0","id":7,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}"#,
        );
        raw_stream.push(b'\n');

        let mut output = Vec::new();
        run_stdio_loop(&state, BufReader::new(raw_stream.as_slice()), &mut output)
            .await
            .expect("oversized line must not terminate stdio loop");

        let text = String::from_utf8(output).expect("valid utf8 output");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        let first: JsonValue = serde_json::from_str(lines[0]).expect("line 1 JSON");
        assert_eq!(first["error"]["code"], serde_json::json!(-32600));
        assert!(
            first.get("id").is_none(),
            "oversized frame error must omit id"
        );
        let second: JsonValue = serde_json::from_str(lines[1]).expect("line 2 JSON");
        assert_eq!(second["id"], serde_json::json!(7));
        assert_eq!(
            second["result"]["resultType"],
            serde_json::json!("complete")
        );
        assert_eq!(
            second["result"]["supportedVersions"],
            serde_json::json!(["2026-07-28"])
        );
    }

    #[tokio::test]
    async fn stdio_loop_exits_cleanly_on_broken_pipe() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let input = br#"{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}"#.to_vec();
        let mut framed = input;
        framed.push(b'\n');
        let result =
            run_stdio_loop(&state, BufReader::new(framed.as_slice()), BrokenPipeWriter).await;
        assert!(
            result.is_ok(),
            "downstream BrokenPipe must terminate stdio loop cleanly without error: {result:?}"
        );
    }

    #[test]
    fn shrink_line_buffer_reclaims_oversized_capacity() {
        let mut buffer = Vec::with_capacity(INITIAL_STDIO_LINE_CAPACITY * 8);
        buffer.extend_from_slice(b"large payload");
        shrink_line_buffer(&mut buffer);
        assert_eq!(buffer, b"");
        assert!(buffer.capacity() <= INITIAL_STDIO_LINE_CAPACITY * 2);
    }
}
