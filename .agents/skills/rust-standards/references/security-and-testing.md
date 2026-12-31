# Rust Security, Error Boundaries & Testing Reference

Details for Section 4 of [SKILL.md](../SKILL.md). Authoritative SSOT for Rust `1.101` and `--all-targets` Clippy rules.

## 1. I/O, TOCTOU & Atomic State (`P-IO-ISOLATION`, `P-TRANSPORT-SECURITY`, `P-ATOMIC-STATE`)
- **Isolation & subprocesses:** Keep `fs`/`Command`/DB/net out of pure logic; forbid `println!`/`eprintln!`/`dbg!` in core libs. Run subprocesses via `Command` arg lists only (forbid `sh -c`, `cmd /C`; guard leading `-`).
- **Path & descriptor guards:** Check `/` or EOF on prefix strips; reject `.`, `..`, `\0`, `%2F`, and symlinks. Guard reads against FIFOs/sockets/dirs/devices via `symlink_metadata` + post-open `file.metadata().is_file()` + `Read::take(MAX_*)`.
- **Atomic writes & symlinks:** Serialize mutations and publish via atomic temp rename with rollback. On symlink-refusing targets, verify `symlink_metadata` + `!is_symlink` before rename (POSIX `rename` otherwise replaces symlinks). When publishing via `fs::hard_link` without overwrite, fall back cleanly on `CrossesDevices`, `Unsupported`, and `PermissionDenied` (FAT32/exFAT/FUSE).
- **Windows metadata retries:** Never call `Path::is_file()`/`is_dir()` under atomic renames or AV (`std` maps `ERROR_ACCESS_DENIED`/`SHARING_VIOLATION` to `false`). Retry `symlink_metadata` via a bounded helper; bind `let mut op = op;` in `#[cfg(not(windows))]` when Windows moves `op`.
- **NTFS atomic-rename canonicalization:** Validate ancestors first, then canonicalize the leaf in a retry helper. On NTFS `POSIX_SEMANTICS` races (`NotFound` or `\$Extend\$Deleted\<id>`), retry only if `symlink_metadata` stays a regular file and identity changed or displaced.
- **NTFS fail-closed & testing:** Fail closed on attempt 0 for symlinks, reparse points, 8.3 aliases, deletions, and unchanged-identity escapes. Isolate retry logic in a generic `*_impl` helper with injectable stat/canonicalize probes.
- **Containment, flags & MIME:** Verify exact relative `Component::Normal` parity (not `starts_with`). Centralize `O_NOFOLLOW | O_NONBLOCK` (`O_DIRECTORY`) across all arches (`riscv*`, `s390x`, `loongarch64`, Apple). Downgrade JS MIME to `text/plain; charset=utf-8` + `nosniff` on untrusted routes.

## 2. Sanitization, Secrets & Errors (`P-SECRET-HYGIENE`, `P-ERR-PRESERVE`, `P-GLOBAL-ERROR-BOUNDARY`)
- **Control & BiDi sanitization:** Sanitize/clamp untrusted paths, tokens, args, and `io::Error` text for `\n`, `\r`, `\0`, ANSI (`\x1b`), C0/C1 (`\u{0080}..=\u{009F}`, `\u{009B}`), and BiDi (`\u{061C}`, `\u{200E}`..`\u{200F}`, `\u{202A}..=\u{202E}`, `\u{2066}..=\u{2069}`).
- **Typed error boundaries:** Use typed error enums (no `Result<T, String>`, no swallowed errors), preserve `Error::source` and `io::ErrorKind`, handle `BrokenPipe`, sanitize across IPC/HTTP/CLI/log/`Display`, and never leak secrets/`Authorization`.

## 3. Testing (`P-TEST-MIRROR`, `M-GLOBAL-TEST-LOCK`, `M-*`)
- **Determinism:** Mirror prod modules (no line caps). Inject clocks, temp dirs, cursors, mock executors, and loopback servers (no `SystemTime::now()` flakiness or `set_current_dir`/`set_var`); lock unavoidable globals with a test `Mutex<()>`.
- **`M-*` catalog:** Semantic assertions + context strings across `M-EXHAUSTIVE-STATE-TESTS`, `M-FALLBACK-TESTS`, `M-EXTREME-BOUND-TESTS` (`0`, `N-1`, `N`, `N+1`, `usize::MAX`), `M-DELIM-INJECT-TESTS` (quotes, CRLF, ANSI, C0/C1, BiDi, key bleed), `M-PATH-EDGE-TESTS`, and `M-IO-TESTS`.
- **Cross-OS test pitfalls:** Never make thousands of hard links to one inode (NTFS caps at `1,023`; parameterize `*_with_limit` on small trees). Never assert `!dir.join(".. ").exists()` on Windows (compare sorted `read_dir` entries); expect disk-canonical casing on Windows.
- **Fast self-consistent tests:** Compare crate version payloads against `env!("CARGO_PKG_VERSION")`, replace fixed sleeps with deterministic hooks/short timeouts, pre-compress large ZIP fixtures once, and bound race loops with `AtomicUsize` counters.

## 4. Rust `1.101` & `--all-targets` Clippy Traps (Authoritative SSOT)
- **Test panic & helper rules:** Workspace Clippy enforces `-D clippy::panic` on `--all-targets`; `clippy.toml` exempts `.expect()`/`.unwrap()` only in `#[test]`/`#[cfg(test)]` (not top-level helpers in `crates/*/tests/*.rs`). Wrap OS-gated test modules/helpers in outer `#[cfg(test)]` with inner `#[cfg(all(unix, ...))]`; compound `#[cfg(all(test, ...))]` forfeits Clippy's `expect_used`/`unwrap_used` test exemption.
- **Assertion idioms:** Return `Result` from integration helpers; avoid `panic!`, `assert_eq!(x, true|false)`, and `assert!(s.is_empty())` (use `assert!(x)`, `assert_eq!(s, b"")`, `assert!(matches!(...))`, `std::slice::from_ref(&x)`).
- **Rust `1.101` lints:** Use `Atomic*::try_update` (not `fetch_update`); pass explicit named args to `format!(concat!(...))`; wrap `fs::hard_link` as `|s, d| fs::hard_link(s, d)` for generic `FnOnce(&Path, &Path)`; wait on `Child` (`zombie_processes`).
- **Pedantic lints:** Avoid `similar_names`, `struct_field_names`, `missing_fields_in_debug`, `needless_pass_by_value`, and `elidable_lifetime_names` across both production and test targets.
- **Cross-target `#[cfg]` `clippy::never_loop`:** Never put the sole `continue` of a retry loop inside target-only `#[cfg(unix)]`/`#[cfg(windows)]`; gate retry loops at the helper boundary instead.
