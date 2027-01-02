// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded newline-delimited JSON-RPC 2.0 stdio transport for MCP clients.

use std::io::ErrorKind;

use serde_json::Value as JsonValue;
use stratomicon_core::{LogLevel, LogSubsystem, PerfTraceSpan};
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
            log_stdio_mcp_rejection(state, "oversized_frame", JSONRPC_INVALID_REQUEST);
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
            let trace_span = PerfTraceSpan::start_if(state.core().should_log_core(LogLevel::Trace));
            let request_bytes = line_buffer.len();
            let (dispatch_kind, outcome) = match mcp::prepare_mcp_raw_message(line_buffer) {
                McpDispatchPlan::Immediate(immediate) => {
                    if let McpWireOutcome::Response { ref payload, .. } = immediate {
                        if let Some(rpc_code) = payload
                            .get("error")
                            .and_then(|err| err.get("code"))
                            .and_then(JsonValue::as_i64)
                        {
                            log_stdio_mcp_rejection(state, "invalid_request", rpc_code);
                        }
                    }
                    ("immediate", immediate)
                }
                McpDispatchPlan::Live(live_request) => {
                    let cloned_state = state.clone();
                    let live_outcome = run_blocking(move || {
                        Ok(mcp::execute_live_mcp_request(&cloned_state, live_request))
                    })
                    .await?;
                    ("live", live_outcome)
                }
            };
            let outcome_kind = match &outcome {
                McpWireOutcome::NoResponse => "notification",
                McpWireOutcome::Response { .. } => dispatch_kind,
                McpWireOutcome::StaticResult { .. } => "static",
            };
            let step_result = match outcome {
                McpWireOutcome::NoResponse => Ok(LoopStep::Continue),
                McpWireOutcome::Response { payload, .. } => write_json_line(writer, &payload).await,
                McpWireOutcome::StaticResult { id, result } => {
                    let mut encoded = mcp::encode_static_jsonrpc_result(&id, result)?;
                    encoded.push(b'\n');
                    write_encoded_line(writer, &encoded).await
                }
            };
            trace_span.finish_with(|duration_us, duration_ms| {
                state.log_event_lazy_async(
                    LogLevel::Trace,
                    LogSubsystem::Mcp,
                    "mcp.request",
                    None,
                    move |fields| {
                        fields.insert("bytes".to_owned(), request_bytes.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("outcome".to_owned(), outcome_kind.to_owned());
                        fields.insert("transport".to_owned(), "stdio".to_owned());
                    },
                );
            });
            step_result
        }
    }
}

/// Logs a sanitized `Warn` diagnostic entry when an incoming stdio MCP frame is rejected.
fn log_stdio_mcp_rejection(state: &ServerState, reason: &'static str, rpc_code: i64) {
    state.log_event_lazy_async(
        LogLevel::Warn,
        LogSubsystem::Mcp,
        "mcp.request.rejected",
        None,
        move |fields| {
            fields.insert("reason".to_owned(), reason.to_owned());
            fields.insert("rpc_code".to_owned(), rpc_code.to_string());
            fields.insert("transport".to_owned(), "stdio".to_owned());
        },
    );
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
        let (consumed, found_newline) = match reader.fill_buf().await {
            Ok(available) => {
                if available.is_empty() {
                    return Ok(finish_eof(output, oversized));
                }
                scan_chunk_for_newline(available, output, &mut oversized)
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(ServerError::Io(error)),
        };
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

/// Writes a newline-terminated JSON byte buffer, retrying `EINTR` and treating `BrokenPipe` as clean exit.
async fn write_encoded_line<W>(writer: &mut W, encoded: &[u8]) -> Result<LoopStep, ServerError>
where
    W: AsyncWrite + Unpin,
{
    let mut remaining = encoded;
    while !remaining.is_empty() {
        match writer.write(remaining).await {
            Ok(0) => {
                return Err(ServerError::Io(std::io::Error::new(
                    ErrorKind::WriteZero,
                    "failed to write complete stdio frame",
                )));
            }
            Ok(written) => {
                remaining = remaining.get(written..).unwrap_or_default();
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) if error.kind() == ErrorKind::BrokenPipe => return Ok(LoopStep::Stop),
            Err(error) => return Err(ServerError::Io(error)),
        }
    }
    loop {
        match writer.flush().await {
            Ok(()) => return Ok(LoopStep::Continue),
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) if error.kind() == ErrorKind::BrokenPipe => return Ok(LoopStep::Stop),
            Err(error) => return Err(ServerError::Io(error)),
        }
    }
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

    struct InterruptedReader {
        data: Vec<u8>,
        interrupted_once: bool,
        position: usize,
    }

    impl tokio::io::AsyncRead for InterruptedReader {
        fn poll_read(
            self: Pin<&mut Self>,
            _context: &mut Context<'_>,
            _buffer: &mut tokio::io::ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    impl AsyncBufRead for InterruptedReader {
        fn poll_fill_buf(
            mut self: Pin<&mut Self>,
            _context: &mut Context<'_>,
        ) -> Poll<std::io::Result<&[u8]>> {
            if !self.interrupted_once {
                self.interrupted_once = true;
                return Poll::Ready(Err(std::io::Error::new(
                    ErrorKind::Interrupted,
                    "simulated eintr on fill_buf",
                )));
            }
            let this = self.get_mut();
            let slice = this.data.get(this.position..).unwrap_or_default();
            Poll::Ready(Ok(slice))
        }

        fn consume(mut self: Pin<&mut Self>, amount: usize) {
            self.position = self.position.saturating_add(amount).min(self.data.len());
        }
    }

    struct InterruptedWriter {
        flushed_interrupted_once: bool,
        output: Vec<u8>,
        write_interrupted_once: bool,
    }

    impl AsyncWrite for InterruptedWriter {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _context: &mut Context<'_>,
            bytes: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            if !self.write_interrupted_once {
                self.write_interrupted_once = true;
                return Poll::Ready(Err(std::io::Error::new(
                    ErrorKind::Interrupted,
                    "simulated eintr on write",
                )));
            }
            let chunk_len = bytes.len().min(7);
            if let Some(chunk) = bytes.get(..chunk_len) {
                self.output.extend_from_slice(chunk);
            }
            Poll::Ready(Ok(chunk_len))
        }

        fn poll_flush(
            mut self: Pin<&mut Self>,
            _context: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            if !self.flushed_interrupted_once {
                self.flushed_interrupted_once = true;
                return Poll::Ready(Err(std::io::Error::new(
                    ErrorKind::Interrupted,
                    "simulated eintr on flush",
                )));
            }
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
    async fn stdio_loop_retries_interrupted_reads_writes_and_flushes() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let mut request_line = br#"{"jsonrpc":"2.0","id":42,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}"#.to_vec();
        request_line.push(b'\n');

        let reader = InterruptedReader {
            data: request_line,
            interrupted_once: false,
            position: 0,
        };
        let mut writer = InterruptedWriter {
            flushed_interrupted_once: false,
            output: Vec::new(),
            write_interrupted_once: false,
        };

        run_stdio_loop(&state, reader, &mut writer)
            .await
            .expect("EINTR must be retried transparently across read, write, and flush");

        assert!(writer.write_interrupted_once);
        assert!(writer.flushed_interrupted_once);
        let response_text = String::from_utf8(writer.output).expect("valid utf8 response");
        let parsed: JsonValue =
            serde_json::from_str(response_text.trim()).expect("valid JSON-RPC response");
        assert_eq!(parsed["id"], serde_json::json!(42));
        assert_eq!(
            parsed["result"]["resultType"],
            serde_json::json!("complete")
        );
    }

    #[tokio::test]
    async fn stdio_loop_emits_mcp_request_trace_telemetry_when_trace_logging_is_enabled() {
        use std::time::Duration;

        use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

        let state = ServerState::new(RuntimeMode::LocalVault);
        let logging_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "logging".to_owned(),
        };
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "enabled".to_owned(),
                scope: logging_scope.clone(),
                value: JsonValue::Bool(true),
            })
            .expect("enable logging");
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "level".to_owned(),
                scope: logging_scope,
                value: JsonValue::String("trace".to_owned()),
            })
            .expect("enable trace logging");

        let mut request_line = br#"{"jsonrpc":"2.0","id":9,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}"#.to_vec();
        request_line.push(b'\n');
        let mut output = Vec::new();
        run_stdio_loop(&state, BufReader::new(request_line.as_slice()), &mut output)
            .await
            .expect("stdio discover succeeds");

        let recorded = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let logs = state.core().get_logs().expect("read logs");
                if logs.lines.iter().any(|entry| {
                    entry.event.as_deref() == Some("mcp.request")
                        && entry.level == Some("trace")
                        && entry.fields.get("transport").map(String::as_str) == Some("stdio")
                        && entry.fields.get("outcome").map(String::as_str) == Some("static")
                        && entry.fields.contains_key("duration_ms")
                        && entry.fields.contains_key("duration_us")
                }) {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        assert!(
            recorded.is_ok(),
            "stdio MCP loop must record mcp.request trace telemetry when Trace is enabled"
        );
    }
}
