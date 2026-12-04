// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded newline-delimited JSON-RPC 2.0 stdio transport for MCP clients.

use tokio::io::{self, AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};

use crate::error::ServerError;
use crate::mcp::{
    handle_mcp_raw_message, jsonrpc_error, McpOutcome, JSONRPC_INVALID_REQUEST,
    MAX_MCP_MESSAGE_BYTES,
};
use crate::state::ServerState;

/// Processes newline-delimited JSON-RPC 2.0 MCP messages from `reader` and writes replies to `writer`.
///
/// # Errors
///
/// Returns [`ServerError`] when reading or writing the underlying streams fails.
pub async fn run_stdio_loop<R, W>(
    state: &ServerState,
    mut reader: R,
    mut writer: W,
) -> Result<(), ServerError>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut line_buffer = Vec::with_capacity(4096);
    loop {
        line_buffer.clear();
        match read_bounded_line(&mut reader, &mut line_buffer).await? {
            BoundedLine::Eof => return Ok(()),
            BoundedLine::Oversized => {
                let error_payload = jsonrpc_error(
                    &serde_json::Value::Null,
                    JSONRPC_INVALID_REQUEST,
                    "MCP message exceeds maximum permitted byte size.",
                );
                write_json_line(&mut writer, &error_payload).await?;
            }
            BoundedLine::Line => {
                if line_buffer.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                if let McpOutcome::Response { payload, .. } =
                    handle_mcp_raw_message(state, &line_buffer)
                {
                    write_json_line(&mut writer, &payload).await?;
                }
            }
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

/// Outcome of reading one newline-delimited frame under [`MAX_MCP_MESSAGE_BYTES`].
enum BoundedLine {
    Eof,
    Line,
    Oversized,
}

/// Resolves end-of-stream state after reading zero bytes from `fill_buf`.
fn finish_eof(output: &[u8], oversized: bool) -> BoundedLine {
    if oversized {
        BoundedLine::Oversized
    } else if output.is_empty() {
        BoundedLine::Eof
    } else {
        BoundedLine::Line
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
            return Ok(if oversized {
                BoundedLine::Oversized
            } else {
                BoundedLine::Line
            });
        }
    }
}

/// Copies up to the next `\n` from `chunk` into `output`, setting `oversized` when limits are exceeded.
fn scan_chunk_for_newline(
    chunk: &[u8],
    output: &mut Vec<u8>,
    oversized: &mut bool,
) -> (usize, bool) {
    let (slice, consumed, found_newline) = match chunk.iter().position(|&byte| byte == b'\n') {
        Some(position) => (&chunk[..position], position + 1, true),
        None => (chunk, chunk.len(), false),
    };

    if !*oversized {
        let remaining = MAX_MCP_MESSAGE_BYTES.saturating_sub(output.len());
        if slice.len() > remaining {
            *oversized = true;
            output.clear();
        } else {
            output.extend_from_slice(slice);
        }
    }

    (consumed, found_newline)
}

/// Serializes `payload` as one compact JSON line followed by `\n` and flushes immediately.
async fn write_json_line<W>(writer: &mut W, payload: &serde_json::Value) -> Result<(), ServerError>
where
    W: AsyncWrite + Unpin,
{
    let encoded = serde_json::to_vec(payload).map_err(|_| ServerError::StateUnavailable)?;
    writer.write_all(&encoded).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use stratomicon_core::RuntimeMode;

    use super::*;

    #[tokio::test]
    async fn stdio_loop_rejects_oversized_line_and_continues_processing() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let mut raw_stream = vec![b'x'; MAX_MCP_MESSAGE_BYTES + 16];
        raw_stream.push(b'\n');
        raw_stream.extend_from_slice(br#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#);
        raw_stream.push(b'\n');

        let mut output = Vec::new();
        run_stdio_loop(&state, BufReader::new(raw_stream.as_slice()), &mut output)
            .await
            .expect("oversized line must not terminate stdio loop");

        let text = String::from_utf8(output).expect("valid utf8 output");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        let first: serde_json::Value = serde_json::from_str(lines[0]).expect("line 1 JSON");
        assert_eq!(first["error"]["code"], serde_json::json!(-32600));
        let second: serde_json::Value = serde_json::from_str(lines[1]).expect("line 2 JSON");
        assert_eq!(second["id"], serde_json::json!(7));
        assert_eq!(second["result"], serde_json::json!({}));
    }
}
