// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Command dispatch and structured output formatting for the `strat-plugin` CLI.
//!
//! Depends strictly on `stratomicon-library`, `stratomicon-plugin`, `stratomicon-ruleset`,
//! `serde`, and `serde_json` with zero dependencies on `stratomicon-core`, `axum`, or Tauri.

#![forbid(unsafe_code)]

pub mod check;
pub mod cli;
pub mod dev;
pub mod init;
pub mod inspect;
pub mod js_css_lint;
pub mod pack;

use std::ffi::OsStr;
use std::fmt::Write as _;
use std::io::{self, Write as _};

use serde::Serialize;
use stratomicon_plugin::{PackOptions, PluginPackReport};

use crate::check::{check_plugin_directory, CheckReport};
use crate::cli::{parse_cli_args, usage_text, version_text, CliCommand};
use crate::dev::{run_dev_watch, DevSyncReport};
use crate::init::{init_plugin, InitReport};
use crate::inspect::{inspect_plugin_directory, InspectReport};
use crate::pack::{pack_plugin, PackFailure};

/// Structured stdout, stderr, and exit code produced by [`run_cli`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CliOutput {
    /// Process exit status (`0` on success, `1` on validation/runtime error, `2` on usage error).
    pub exit_code: i32,
    /// Captured standard error output.
    pub stderr: String,
    /// Captured standard output.
    pub stdout: String,
}

impl CliOutput {
    /// Constructs a failure [`CliOutput`] writing `message` to stderr.
    #[must_use]
    pub fn err(exit_code: i32, message: impl Into<String>) -> Self {
        let mut stderr = message.into();
        if !stderr.ends_with('\n') {
            stderr.push('\n');
        }
        Self {
            exit_code,
            stderr,
            stdout: String::new(),
        }
    }

    /// Constructs a successful [`CliOutput`] writing `message` to stdout.
    #[must_use]
    pub fn ok(message: impl Into<String>) -> Self {
        let mut stdout = message.into();
        if !stdout.ends_with('\n') {
            stdout.push('\n');
        }
        Self {
            exit_code: 0,
            stderr: String::new(),
            stdout,
        }
    }
}

/// JSON error envelope returned when `pack --json` fails during `check`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PackCheckFailureJson<'a> {
    check: &'a CheckReport,
    ok: bool,
}

/// Parses and executes a `strat-plugin` CLI invocation, returning structured [`CliOutput`].
#[must_use]
pub fn run_cli<I, S>(arguments: I) -> CliOutput
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let command = match parse_cli_args(arguments) {
        Ok(cmd) => cmd,
        Err(error) => return CliOutput::err(2, format!("Error: {error}")),
    };

    match command {
        CliCommand::Help(topic) => CliOutput::ok(usage_text(topic)),
        CliCommand::Version => CliOutput::ok(version_text()),
        CliCommand::Init(args) => match init_plugin(&args) {
            Ok(report) => format_init_output(&report, args.json),
            Err(error) => CliOutput::err(1, format!("Error: {error}")),
        },
        CliCommand::Check(args) => {
            let options = PackOptions {
                canonical_runtime_only: !args.all_files,
            };
            let report = check_plugin_directory(&args.dir, options);
            format_check_output(&report, args.json)
        }
        CliCommand::Pack(args) => match pack_plugin(&args) {
            Ok(report) => format_pack_output(&report, args.json),
            Err(PackFailure::CheckFailed(check_report)) => {
                format_pack_check_failure(&check_report, args.json)
            }
            Err(PackFailure::PackError(message)) => CliOutput::err(1, format!("Error: {message}")),
        },
        CliCommand::Inspect(args) => {
            let options = PackOptions {
                canonical_runtime_only: !args.all_files,
            };
            match inspect_plugin_directory(&args.dir, options) {
                Ok(report) => format_inspect_output(&report, args.json),
                Err(error) => CliOutput::err(1, format!("Error: {error}")),
            }
        }
        CliCommand::Dev(args) => {
            let json_mode = args.json;
            match run_dev_watch(&args, |report| {
                if json_mode {
                    if let Ok(line) = serde_json::to_string(report) {
                        let _ = writeln!(io::stdout(), "{line}");
                    }
                } else {
                    let _ = writeln!(io::stdout(), "{}", format_dev_human(report));
                }
            }) {
                Ok(report) => format_dev_output(&report, args.json),
                Err(error) => CliOutput::err(1, format!("Error: {error}")),
            }
        }
    }
}

/// Formats a [`CheckReport`] as JSON or concise human-readable diagnostics.
fn format_check_output(report: &CheckReport, json: bool) -> CliOutput {
    if json {
        return serialize_json_output(report, i32::from(!report.ok));
    }
    if report.ok {
        let id = report.plugin_id.as_deref().unwrap_or("unknown");
        let version = report.plugin_version.as_deref().unwrap_or("0.0.0");
        let digest = report.package_sha256.as_deref().unwrap_or("");
        let mut out = format!(
            "Check passed: {id} {version} ({} runtime file(s), sha256:{digest})",
            report.file_count
        );
        for warning in &report.warnings {
            let _ = write!(out, "\n  [warn] {}", format_diagnostic_line(warning));
        }
        return CliOutput::ok(out);
    }
    let mut err = format!("Check failed with {} error(s):", report.errors.len());
    for diagnostic in &report.errors {
        let _ = write!(err, "\n  [error] {}", format_diagnostic_line(diagnostic));
    }
    for warning in &report.warnings {
        let _ = write!(err, "\n  [warn] {}", format_diagnostic_line(warning));
    }
    CliOutput::err(1, err)
}

/// Formats one human-readable `dev` sync summary line.
fn format_dev_human(report: &DevSyncReport) -> String {
    format!(
        "Synced {} {} -> {} ({} copied, {} unchanged, {} removed, sha256:{})",
        report.plugin_id,
        report.plugin_version,
        report.target_dir,
        report.copied_files,
        report.unchanged_files,
        report.removed_files,
        report.package_sha256
    )
}

/// Formats a [`DevSyncReport`] for `dev --once`.
fn format_dev_output(report: &DevSyncReport, json: bool) -> CliOutput {
    if json {
        return serialize_json_output(report, 0);
    }
    CliOutput::ok(format_dev_human(report))
}

/// Formats one [`crate::check::CheckDiagnostic`] line for human terminal output.
fn format_diagnostic_line(diagnostic: &crate::check::CheckDiagnostic) -> String {
    match (&diagnostic.path, diagnostic.line) {
        (Some(path), Some(line)) => {
            format!("{path}:{line} [{}] {}", diagnostic.code, diagnostic.message)
        }
        (Some(path), None) => format!("{path} [{}] {}", diagnostic.code, diagnostic.message),
        (None, Some(line)) => format!("line {line} [{}] {}", diagnostic.code, diagnostic.message),
        (None, None) => format!("[{}] {}", diagnostic.code, diagnostic.message),
    }
}

/// Formats an [`InitReport`] as JSON or human-readable summary.
fn format_init_output(report: &InitReport, json: bool) -> CliOutput {
    if json {
        return serialize_json_output(report, 0);
    }
    let mut out = format!(
        "Initialized plugin `{}` ({}) in {} ({} files):",
        report.plugin_id,
        report.template,
        report.target_dir,
        report.created_files.len()
    );
    for path in &report.created_files {
        let _ = write!(out, "\n  {path}");
    }
    CliOutput::ok(out)
}

/// Formats an [`InspectReport`] as pretty JSON or human-readable summary.
fn format_inspect_output(report: &InspectReport, json: bool) -> CliOutput {
    if json {
        return serialize_json_output(report, 0);
    }
    let mut out = format!(
        "Plugin: {} ({})\nVersion: {}\nOrigin: {}\nRisk: {} ({})\nIsolation: {}\nPackage SHA-256: {}\nRuntime files: {}\nRulesets: {}\nDeclarative views: {}",
        report.manifest.id,
        report.manifest.name,
        report.manifest.version,
        report.manifest.origin.as_str(),
        report.trust_profile.risk_label,
        report.trust_profile.risk_category,
        report.trust_profile.isolation_level.display_label(),
        report.package_sha256,
        report.runtime_files.len(),
        report.rulesets.len(),
        report.declarative_views.len(),
    );
    for file in &report.runtime_files {
        let _ = write!(out, "\n  - {file}");
    }
    CliOutput::ok(out)
}

/// Formats a failed `check` step inside `pack`.
fn format_pack_check_failure(check_report: &CheckReport, json: bool) -> CliOutput {
    if json {
        let payload = PackCheckFailureJson {
            check: check_report,
            ok: false,
        };
        return serialize_json_output(&payload, 1);
    }
    format_check_output(check_report, false)
}

/// Formats a successful [`PluginPackReport`] as JSON or concise summary.
fn format_pack_output(report: &PluginPackReport, json: bool) -> CliOutput {
    if json {
        return serialize_json_output(report, 0);
    }
    CliOutput::ok(format!(
        "Packed {} ({} bytes compressed, {} bytes raw, {} files, sha256:{})",
        report.output_path,
        report.compressed_bytes,
        report.uncompressed_bytes,
        report.file_count,
        report.package_sha256
    ))
}

/// Serializes `value` as pretty-printed JSON into [`CliOutput`] with `exit_code`.
fn serialize_json_output<T: Serialize>(value: &T, exit_code: i32) -> CliOutput {
    match serde_json::to_string_pretty(value) {
        Ok(mut text) => {
            text.push('\n');
            CliOutput {
                exit_code,
                stderr: String::new(),
                stdout: text,
            }
        }
        Err(error) => CliOutput::err(1, format!("Failed to serialize JSON output: {error}")),
    }
}
