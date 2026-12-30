// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Checked deterministic `.nomp` packaging (`strat-plugin pack`).

use std::path::PathBuf;

use stratomicon_plugin::{pack_plugin_directory_with_options, PackOptions, PluginPackReport};

use crate::check::{check_plugin_directory, CheckReport};
use crate::cli::PackArgs;

/// Failure outcome returned by [`pack_plugin`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PackFailure {
    /// Host-parity validation (`check`) failed before packaging began.
    CheckFailed(Box<CheckReport>),
    /// Archive packing failed after validation.
    PackError(String),
}

/// Validates `args.dir` via [`check_plugin_directory`] and writes a deterministic, round-trip
/// verified `.nomp` archive.
///
/// # Errors
///
/// Returns [`PackFailure::CheckFailed`] when validation fails (without writing any output file)
/// or [`PackFailure::PackError`] when packaging fails.
pub fn pack_plugin(args: &PackArgs) -> Result<PluginPackReport, PackFailure> {
    let options = PackOptions {
        canonical_runtime_only: !args.all_files,
    };
    let check_report = check_plugin_directory(&args.dir, options);
    if !check_report.ok {
        return Err(PackFailure::CheckFailed(Box::new(check_report)));
    }

    let plugin_id = check_report
        .plugin_id
        .as_deref()
        .ok_or_else(|| PackFailure::PackError("Missing validated plugin ID.".to_owned()))?;
    let plugin_version = check_report
        .plugin_version
        .as_deref()
        .ok_or_else(|| PackFailure::PackError("Missing validated plugin version.".to_owned()))?;
    let archive_name = format!("{plugin_id}-{plugin_version}.nomp");

    let output_path: PathBuf = if let Some(explicit) = &args.out {
        explicit.clone()
    } else if let Some(out_dir) = &args.out_dir {
        out_dir.join(&archive_name)
    } else {
        args.dir.join("dist").join(&archive_name)
    };

    pack_plugin_directory_with_options(&args.dir, &output_path, options)
        .map_err(|error| PackFailure::PackError(format!("Failed to pack `.nomp` archive: {error}")))
}
