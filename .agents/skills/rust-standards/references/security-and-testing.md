# Rust Security, Error Boundaries & Testing Reference

Details for Sections 4, 5, and 6 of [SKILL.md](../SKILL.md).

## 1. I/O, TOCTOU & Atomic State (`P-IO-ISOLATION`, `P-TRANSPORT-SECURITY`, `P-ATOMIC-STATE`)
- Isolate `std::fs`, `std::process::Command`, DB, and network I/O from pure domain/parser logic; forbid `println!`/`eprintln!`/`dbg!` in core libs (route CLI/diagnostics to `stderr` or structured buffers).
- Run subprocesses via `Command` arg lists only (forbid `sh -c`, `cmd /C`; guard leading-dash flag injection).
- Verify `/` or end-of-string when stripping path/URL prefixes; reject `.`, `..`, `\0`, `%2F`, and symlink escapes.
- Guard `std::fs` reads against FIFOs/sockets/dirs/devices via `symlink_metadata` + post-open `file.metadata().is_file()` + `Read::take(MAX_*)`; verify parent existence and distinct target paths before multi-file writes.
- Serialize concurrent mutations; preserve or roll back valid memory/disk state (atomic temp-file publication) on persistence/I/O failure.

## 2. Sanitization, Secrets & Errors (`P-SECRET-HYGIENE`, `P-ERR-PRESERVE`, `P-GLOBAL-ERROR-BOUNDARY`)
- Sanitize and clamp untrusted paths, tokens, CLI args, and `io::Error` text containing `\n`, `\r`, `\0`, ANSI (`\x1b`), C0/C1 (`\u{0080}..=\u{009F}`, CSI `\u{009B}`), or Unicode BiDi overrides (`\u{061C}`, `\u{200E}`, `\u{200F}`, `\u{202A}..=\u{202E}`, `\u{2066}..=\u{2069}`).
- Never hardcode credentials or expose secrets/`Authorization` in logs, `Debug`/`Display`, or errors.
- Typed error enums only (no `Result<T, String>`, no swallowed errors); preserve `Error::source` and `io::ErrorKind`; handle `BrokenPipe` cleanly; use `format!` for error text; sanitize/clamp across IPC/HTTP/CLI/log/`Display` boundaries and guard top-level entries.

## 3. Testing (`P-TEST-MIRROR`, `M-GLOBAL-TEST-LOCK`, `M-*`)
- Mirror prod modules in `#[cfg(test)] mod tests` and integration tests (no line caps). Keep parallel-safe and deterministic: inject clocks, temp dirs, cursors, mock executors, loopback servers (no `SystemTime::now()` flakiness or `set_current_dir`/`set_var`). Lock unavoidable global test state (`LazyLock`/`RwLock`) with a `#[cfg(test)]` `Mutex<()>`.
- Semantic assertions (`.contains()`, typed variants) + concise context strings in loops, tables, and state transitions.
- `M-EXHAUSTIVE-STATE-TESTS` & `M-FALLBACK-TESTS`: every enum variant, error kind, state transition, required `_ =>` arm.
- `M-EXTREME-BOUND-TESTS`: `0`, `N-1`, `N`, `N+1`, `usize::MAX` sizing/clamping, empty/whitespace, max nesting depth.
- `M-DELIM-INJECT-TESTS`: delimiter, quote, escape, comment, CRLF/LF, ANSI, C0/C1, BiDi, composite-key bleed (`A:`+`B` vs `A`+`:B`).
- `M-PATH-EDGE-TESTS`: `.`, `..`, `\0`, `%2F`, hidden (`.env`), trailing dot (`file.`), compound ext (`.tar.gz`), trailing `/`, symlinks, POSIX/Windows separators, empty path.
- `M-IO-TESTS`: isolated FS, memory cursor, mock executor, loopback server failures without external networks.
