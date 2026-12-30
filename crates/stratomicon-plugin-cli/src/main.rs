// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Standalone `strat-plugin` CLI binary entry point for Stratomicon plugin authoring.

#![forbid(unsafe_code)]

use std::env;
use std::io::{self, Write};
use std::process;

use stratomicon_plugin_cli::run_cli;

/// Executes `strat-plugin` with process OS arguments and exits with the structured status code.
fn main() {
    let output = run_cli(env::args_os());
    if !output.stdout.is_empty() {
        let _ = io::stdout().write_all(output.stdout.as_bytes());
    }
    if !output.stderr.is_empty() {
        let _ = io::stderr().write_all(output.stderr.as_bytes());
    }
    if output.exit_code != 0 {
        process::exit(output.exit_code);
    }
}
