// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop command-line option parsing for `--dev-plugin` and `--dev-trust-host-permissions`.

#[cfg(not(target_os = "android"))]
use std::ffi::OsStr;
use std::ffi::OsString;
#[cfg(all(unix, not(target_os = "android")))]
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;

/// Maximum number of explicit desktop `--dev-plugin` checkout directories accepted per launch.
pub const MAX_DEV_PLUGIN_DIRS: usize = 4;

/// Parsed startup CLI options controlling desktop developer plugin loading and session trust.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct AppCliOptions {
    /// Explicit local plugin checkout root directories passed via `--dev-plugin`.
    pub dev_plugin_dirs: Vec<PathBuf>,
    /// True when `--dev-trust-host-permissions` opted into per-session in-memory host trust.
    pub dev_trust_host_permissions: bool,
}

/// Parses desktop startup CLI options from the current process arguments (`std::env::args_os`).
///
/// Always returns [`AppCliOptions::default()`] on Android targets.
///
/// # Errors
///
/// Returns a concise error message when `--dev-plugin` omits its path value or exceeds
/// [`MAX_DEV_PLUGIN_DIRS`].
pub fn parse_cli_args() -> Result<AppCliOptions, String> {
    #[cfg(target_os = "android")]
    {
        Ok(AppCliOptions::default())
    }
    #[cfg(not(target_os = "android"))]
    {
        parse_cli_args_from(std::env::args_os().skip(1))
    }
}

/// Parses desktop startup CLI options from an explicit argument iterator while gracefully ignoring
/// unrelated OS or Tauri launcher flags (such as `-psn_*` or unknown `--*` flags).
///
/// Always returns [`AppCliOptions::default()`] on Android targets.
///
/// # Errors
///
/// Returns a concise error message when `--dev-plugin` omits its path value or exceeds
/// [`MAX_DEV_PLUGIN_DIRS`].
pub fn parse_cli_args_from<I, S>(args: I) -> Result<AppCliOptions, String>
where
    I: IntoIterator<Item = S>,
    S: Into<OsString>,
{
    #[cfg(target_os = "android")]
    {
        let _ = args;
        Ok(AppCliOptions::default())
    }
    #[cfg(not(target_os = "android"))]
    {
        let mut options = AppCliOptions::default();
        let mut iter = args.into_iter().map(Into::into);
        while let Some(arg) = iter.next() {
            if arg == "--" {
                break;
            }
            if arg == "--dev-trust-host-permissions" {
                options.dev_trust_host_permissions = true;
                continue;
            }
            if arg == "--dev-plugin" {
                let Some(value) = iter.next() else {
                    return Err("Missing directory path after --dev-plugin.".to_owned());
                };
                if value.is_empty()
                    || value == "--dev-plugin"
                    || value == "--dev-trust-host-permissions"
                {
                    return Err("Missing directory path after --dev-plugin.".to_owned());
                }
                push_dev_plugin_dir(&mut options.dev_plugin_dirs, PathBuf::from(value))?;
                continue;
            }
            if let Some(value) = extract_dev_plugin_equals_value(arg.as_os_str()) {
                if value.as_os_str().is_empty() {
                    return Err("Missing directory path after --dev-plugin=.".to_owned());
                }
                push_dev_plugin_dir(&mut options.dev_plugin_dirs, value)?;
            }
        }
        Ok(options)
    }
}

/// Extracts the path suffix from a `--dev-plugin=<path>` argument without losing non-UTF-8 Unix bytes.
#[cfg(not(target_os = "android"))]
fn extract_dev_plugin_equals_value(arg: &OsStr) -> Option<PathBuf> {
    #[cfg(unix)]
    {
        let rest = arg.as_bytes().strip_prefix(b"--dev-plugin=")?;
        Some(PathBuf::from(OsStr::from_bytes(rest)))
    }
    #[cfg(not(unix))]
    {
        let rest = arg.to_str()?.strip_prefix("--dev-plugin=")?;
        Some(PathBuf::from(rest))
    }
}

/// Appends `path` to `dirs` after checking [`MAX_DEV_PLUGIN_DIRS`] before growth.
#[cfg(not(target_os = "android"))]
fn push_dev_plugin_dir(dirs: &mut Vec<PathBuf>, path: PathBuf) -> Result<(), String> {
    if dirs.len() >= MAX_DEV_PLUGIN_DIRS {
        return Err(format!(
            "At most {MAX_DEV_PLUGIN_DIRS} --dev-plugin directories may be specified."
        ));
    }
    dirs.push(path);
    Ok(())
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use super::*;

    #[test]
    fn parse_cli_args_from_supports_both_dev_plugin_forms_and_ignores_unknown_launcher_flags() {
        let parsed = parse_cli_args_from([
            "stratomicon",
            "-psn_0_12345",
            "--unknown-launcher-flag",
            "--other=value",
            "--dev-plugin",
            "/tmp/alpha-plugin",
            "--dev-plugin=/tmp/beta-plugin",
            "--dev-trust-host-permissions",
        ])
        .expect("valid CLI flags must parse");

        assert_eq!(
            parsed,
            AppCliOptions {
                dev_plugin_dirs: vec![
                    PathBuf::from("/tmp/alpha-plugin"),
                    PathBuf::from("/tmp/beta-plugin"),
                ],
                dev_trust_host_permissions: true,
            }
        );
    }

    #[test]
    fn parse_cli_args_from_enforces_dir_cap_missing_values_and_double_dash_terminator() {
        let exact_cap = parse_cli_args_from([
            "--dev-plugin",
            "/tmp/p1",
            "--dev-plugin=/tmp/p2",
            "--dev-plugin",
            "/tmp/p3",
            "--dev-plugin=/tmp/p4",
        ])
        .expect("exact MAX_DEV_PLUGIN_DIRS count must succeed");
        assert_eq!(exact_cap.dev_plugin_dirs.len(), MAX_DEV_PLUGIN_DIRS);
        assert!(!exact_cap.dev_trust_host_permissions);

        let over_cap = parse_cli_args_from([
            "--dev-plugin",
            "/tmp/p1",
            "--dev-plugin",
            "/tmp/p2",
            "--dev-plugin",
            "/tmp/p3",
            "--dev-plugin",
            "/tmp/p4",
            "--dev-plugin",
            "/tmp/p5",
        ]);
        assert!(
            over_cap.is_err(),
            "exceeding MAX_DEV_PLUGIN_DIRS must fail cleanly"
        );

        for invalid_case in [
            vec!["--dev-plugin"],
            vec!["--dev-plugin", ""],
            vec!["--dev-plugin="],
            vec!["--dev-plugin", "--dev-trust-host-permissions"],
            vec!["--dev-plugin", "--dev-plugin"],
        ] {
            assert!(
                parse_cli_args_from(invalid_case.clone()).is_err(),
                "expected error for malformed dev-plugin args: {invalid_case:?}"
            );
        }

        let after_terminator = parse_cli_args_from([
            "--dev-plugin",
            "/tmp/before",
            "--",
            "--dev-plugin",
            "/tmp/after",
            "--dev-trust-host-permissions",
        ])
        .expect("double-dash terminator must stop flag parsing");
        assert_eq!(
            after_terminator,
            AppCliOptions {
                dev_plugin_dirs: vec![PathBuf::from("/tmp/before")],
                dev_trust_host_permissions: false,
            }
        );
    }
}
