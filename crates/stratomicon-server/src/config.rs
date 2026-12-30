// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! CLI argument and environment variable configuration for `stratomicon-server`.

use std::env;
use std::ffi::{OsStr, OsString};
use std::fmt::{Debug, Display, Formatter, Result as FmtResult};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::str::FromStr;

use stratomicon_core::{DEFAULT_SETTINGS_SERVER_BIND_ADDRESS, EXCLUDE_REQUIRED_CORE_PLUGINS};
use stratomicon_library::is_truthy_env_flag;

use crate::error::ServerError;

/// Environment variable configuring an optional bearer token for HTTP and MCP endpoints.
pub const API_TOKEN_ENV_VAR: &str = "STRATOMICON_API_TOKEN";

/// Environment variable configuring an explicit device `settings.json` path.
pub const CONFIG_PATH_ENV_VAR: &str = "STRATOMICON_CONFIG_PATH";

/// Environment variable overriding the bundled Core plugins directory path.
pub const CORE_PLUGINS_DIR_ENV_VAR: &str = "STRATOMICON_CORE_PLUGINS_DIR";

/// Environment variable overriding the local device data directory for per-vault runtime state.
pub const DATA_DIR_ENV_VAR: &str = "STRATOMICON_DATA_DIR";

/// Default local loopback socket address used by the HTTP API and Streamable HTTP MCP server.
pub const DEFAULT_BIND_ADDRESS: &str = DEFAULT_SETTINGS_SERVER_BIND_ADDRESS;

/// Environment variable disabling all mandatory (`required true`) bundled Core plugins in bare App Shell skeleton mode.
pub const DISABLE_APP_PLUGINS_ENV_VAR: &str = "STRATOMICON_DISABLE_APP_PLUGINS";

/// Environment variable configuring an optional static frontend directory for browser debugging.
pub const FRONTEND_DIR_ENV_VAR: &str = "STRATOMICON_FRONTEND_DIR";

/// Environment variable enabling structured stderr debug diagnostics (`debug`).
pub const LOG_LEVEL_ENV_VAR: &str = "STRATOMICON_LOG";

/// Maximum permitted byte length for an optional bearer authentication token.
pub const MAX_AUTH_TOKEN_BYTES: usize = 512;

/// Environment variable controlling starter `.nom` vault seeding (`true` or `false`).
pub const SEED_VAULT_ENV_VAR: &str = "STRATOMICON_SEED_VAULT";

/// Environment variable overriding the HTTP bind socket address.
pub const SERVER_BIND_ENV_VAR: &str = "STRATOMICON_SERVER_BIND";

/// Environment variable selecting the transport mode (`http` or `stdio`).
pub const SERVER_TRANSPORT_ENV_VAR: &str = "STRATOMICON_SERVER_TRANSPORT";

/// Environment variable configuring the initial vault directory path.
pub const VAULT_PATH_ENV_VAR: &str = "STRATOMICON_VAULT_PATH";

/// Default loopback TCP port bound when no bind address is configured.
const DEFAULT_PORT: u16 = 3847;

/// Result of parsing CLI arguments and environment variables for `stratomicon-server`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CliParseOutcome {
    /// Server should start using the parsed configuration.
    Config(Box<ServerConfig>),
    /// User passed `-h` or `--help` at a flag position and expects usage text.
    Help,
}

/// Server startup configuration parsed from CLI flags and environment variables.
#[derive(Clone, Eq, PartialEq)]
pub struct ServerConfig {
    /// Optional bearer token protecting HTTP API and MCP endpoints.
    pub auth_token: Option<String>,
    /// Local socket address bound in HTTP transport mode.
    pub bind_address: SocketAddr,
    /// Optional explicit device `settings.json` path overriding default data-dir settings discovery.
    pub config_path: Option<PathBuf>,
    /// Optional directory containing bundled Core plugins.
    pub core_plugins_dir: Option<PathBuf>,
    /// Optional explicit device-local data directory for per-vault runtime state (`SQLite`, history, sync).
    pub data_dir: Option<PathBuf>,
    /// Static Core plugin exclusion patterns (such as `&[EXCLUDE_REQUIRED_CORE_PLUGINS]` when `STRATOMICON_DISABLE_APP_PLUGINS` is set).
    pub excluded_core_plugins: &'static [&'static str],
    /// True when `--bind` or `STRATOMICON_SERVER_BIND` was explicitly provided.
    pub explicit_bind_address: bool,
    /// True when `--no-seed` or `STRATOMICON_SEED_VAULT` was explicitly provided.
    pub explicit_seed_flag: bool,
    /// Optional static frontend directory served for local browser debugging.
    pub frontend_dir: Option<PathBuf>,
    /// Whether to seed starter `.nom` files when opening an empty vault at startup.
    pub seed_vault_if_empty: bool,
    /// Active server transport mode (`Http` or `Stdio`).
    pub transport: TransportMode,
    /// Optional initial vault directory path.
    pub vault_path: Option<PathBuf>,
}

impl ServerConfig {
    /// Parses server configuration from the current process arguments and environment variables.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when flags, socket address, token bounds are invalid, or help is requested.
    pub fn from_process() -> Result<Self, ServerError> {
        match Self::parse_process()? {
            CliParseOutcome::Config(config) => Ok(*config),
            CliParseOutcome::Help => Err(ServerError::BadRequest {
                code: "help_requested",
                message: "Usage help was requested via command-line flag.",
            }),
        }
    }

    /// Parses configuration from explicit UTF-8 arguments and an environment lookup closure.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when flags, socket address, token bounds are invalid, or help is requested.
    pub fn parse_args_and_env<I, S, F>(arguments: I, env_lookup: F) -> Result<Self, ServerError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
        F: Fn(&str) -> Option<String>,
    {
        let os_arguments = arguments
            .into_iter()
            .map(|entry| OsString::from(entry.as_ref()));
        match Self::parse_os_args_and_env(os_arguments, |name| {
            env_lookup(name).map(OsString::from)
        })? {
            CliParseOutcome::Config(config) => Ok(*config),
            CliParseOutcome::Help => Err(ServerError::BadRequest {
                code: "help_requested",
                message: "Usage help was requested via command-line flag.",
            }),
        }
    }

    /// Parses configuration from raw OS arguments and an OS environment lookup closure without UTF-8 panics.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when flags, socket address, or token bounds are invalid.
    pub fn parse_os_args_and_env<I, S, F>(
        arguments: I,
        env_lookup: F,
    ) -> Result<CliParseOutcome, ServerError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
        F: Fn(&str) -> Option<OsString>,
    {
        let mut config = Self::from_env(&env_lookup)?;
        let raw_arguments: Vec<OsString> = arguments
            .into_iter()
            .skip(1)
            .map(|entry| entry.as_ref().to_os_string())
            .collect();
        if apply_cli_arguments(&mut config, &raw_arguments)? {
            return Ok(CliParseOutcome::Help);
        }
        Ok(CliParseOutcome::Config(Box::new(config)))
    }

    /// Parses current process `OsString` arguments and environment variables, distinguishing `--help`.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when flags, socket address, or token bounds are invalid.
    pub fn parse_process() -> Result<CliParseOutcome, ServerError> {
        Self::parse_os_args_and_env(env::args_os(), |name| env::var_os(name))
    }

    /// Builds baseline configuration populated from environment variables.
    fn from_env<F>(env_lookup: &F) -> Result<Self, ServerError>
    where
        F: Fn(&str) -> Option<OsString>,
    {
        let (bind_address, explicit_bind_address) =
            match env_utf8_trimmed(env_lookup, SERVER_BIND_ENV_VAR)? {
                Some(raw_value) => (parse_loopback_bind_address(&raw_value)?, true),
                None => (
                    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), DEFAULT_PORT),
                    false,
                ),
            };
        let auth_token = api_token_from_lookup(env_lookup)?;
        let transport = match env_utf8_trimmed(env_lookup, SERVER_TRANSPORT_ENV_VAR)? {
            Some(raw_value) => raw_value.parse::<TransportMode>()?,
            None => TransportMode::Http,
        };
        let (seed_vault_if_empty, explicit_seed_flag) =
            match env_utf8_trimmed(env_lookup, SEED_VAULT_ENV_VAR)? {
                Some(raw_value) => (parse_bool_flag(&raw_value)?, true),
                None => (true, false),
            };
        let disable_app_flag = env_utf8_trimmed(env_lookup, DISABLE_APP_PLUGINS_ENV_VAR)?;
        let excluded_core_plugins: &'static [&'static str] =
            if is_truthy_env_flag(disable_app_flag.as_deref()) {
                &[EXCLUDE_REQUIRED_CORE_PLUGINS]
            } else {
                &[]
            };

        Ok(Self {
            auth_token,
            bind_address,
            config_path: optional_path_from_env(env_lookup, CONFIG_PATH_ENV_VAR)?,
            core_plugins_dir: optional_path_from_env(env_lookup, CORE_PLUGINS_DIR_ENV_VAR)?,
            data_dir: optional_path_from_env(env_lookup, DATA_DIR_ENV_VAR)?,
            excluded_core_plugins,
            explicit_bind_address,
            explicit_seed_flag,
            frontend_dir: optional_path_from_env(env_lookup, FRONTEND_DIR_ENV_VAR)?,
            seed_vault_if_empty,
            transport,
            vault_path: optional_path_from_env(env_lookup, VAULT_PATH_ENV_VAR)?,
        })
    }
}

impl Debug for ServerConfig {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        let token_summary = if self.auth_token.is_some() {
            "[REDACTED]"
        } else {
            "None"
        };
        formatter
            .debug_struct("ServerConfig")
            .field("auth_token", &token_summary)
            .field("bind_address", &self.bind_address)
            .field("config_path", &self.config_path)
            .field("core_plugins_dir", &self.core_plugins_dir)
            .field("data_dir", &self.data_dir)
            .field("excluded_core_plugins", &self.excluded_core_plugins)
            .field("explicit_bind_address", &self.explicit_bind_address)
            .field("explicit_seed_flag", &self.explicit_seed_flag)
            .field("frontend_dir", &self.frontend_dir)
            .field("seed_vault_if_empty", &self.seed_vault_if_empty)
            .field("transport", &self.transport)
            .field("vault_path", &self.vault_path)
            .finish()
    }
}

/// Transport mode selected for `stratomicon-server`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TransportMode {
    /// `axum` HTTP REST API and Streamable HTTP MCP transport.
    Http,
    /// Newline-delimited JSON-RPC 2.0 MCP transport over `stdin` and `stdout`.
    Stdio,
}

impl TransportMode {
    /// Returns the canonical lowercase transport mode name.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Stdio => "stdio",
        }
    }
}

impl Display for TransportMode {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for TransportMode {
    type Err = ServerError;

    fn from_str(raw_value: &str) -> Result<Self, Self::Err> {
        let trimmed = raw_value.trim();
        if trimmed.eq_ignore_ascii_case("http") {
            return Ok(Self::Http);
        }
        if trimmed.eq_ignore_ascii_case("stdio") {
            return Ok(Self::Stdio);
        }
        Err(ServerError::BadRequest {
            code: "invalid_transport_mode",
            message: "Transport mode must be either http or stdio.",
        })
    }
}

/// Single step outcome when advancing through CLI argument tokens.
enum CliStep {
    Consumed(usize),
    Help,
}

/// Reads and validates the optional bearer token from `STRATOMICON_API_TOKEN`.
///
/// # Errors
///
/// Returns [`ServerError`] when `STRATOMICON_API_TOKEN` is invalid UTF-8, exceeds bounds,
/// or contains non-printable ASCII characters.
pub fn api_token_from_env() -> Result<Option<String>, ServerError> {
    api_token_from_lookup(&|key| env::var_os(key))
}

/// Parses a strict loopback bind address (`127.0.0.1:<port>`, `[::1]:<port>`, or case-insensitive
/// `localhost:<port>`, with non-zero `port` in `1..=65535` and no leading zeros).
///
/// Resolves `localhost:<port>` to `127.0.0.1:<port>` and rejects non-canonical loopback addresses
/// (`127.0.0.2`), scoped IPv6 addresses (`[::1%1]`), non-loopback interfaces (`0.0.0.0`), and port `0`.
///
/// # Errors
///
/// Returns [`ServerError::BadRequest`] with code `invalid_bind_address` when the input is
/// malformed, non-loopback, or specifies port `0`.
pub fn parse_loopback_bind_address(raw_value: &str) -> Result<SocketAddr, ServerError> {
    let trimmed = raw_value.trim();
    if trimmed.is_empty() {
        return Err(invalid_bind_address_error());
    }
    let Some((host, port_text)) = trimmed.rsplit_once(':') else {
        return Err(invalid_bind_address_error());
    };
    if port_text.is_empty()
        || port_text.starts_with('0')
        || !port_text.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(invalid_bind_address_error());
    }
    let port = port_text
        .parse::<u16>()
        .map_err(|_| invalid_bind_address_error())?;
    if port == 0 {
        return Err(invalid_bind_address_error());
    }
    let ip_address = if host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost") {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    } else if host == "[::1]" {
        IpAddr::V6(Ipv6Addr::LOCALHOST)
    } else {
        return Err(invalid_bind_address_error());
    };
    Ok(SocketAddr::new(ip_address, port))
}

/// Returns concise CLI usage text written to stderr on `--help`.
#[must_use]
pub const fn usage_text() -> &'static str {
    "Usage: stratomicon-server [OPTIONS]\n\
     Options:\n\
       --bind <ADDR>              HTTP bind address (default: 127.0.0.1:3847 or settings.json)\n\
       --config <PATH>            Explicit device settings.json file path\n\
       --data-dir <PATH>          Local device data directory for settings, index, history, and sync\n\
       --vault <PATH>             Vault directory to open at startup\n\
       --core-plugins-dir <PATH>  Directory containing bundled Core plugins\n\
       --frontend-dir <PATH>      Optional static frontend directory for local browser debug\n\
       --auth-token <TOKEN>       Optional Bearer token required by HTTP API and MCP\n\
       --no-seed                  Do not seed starter .nom files when opening an empty vault\n\
       --stdio                    Run MCP over newline-delimited JSON-RPC stdio\n\
       --transport <http|stdio>   Select transport mode (default: http)\n\
       -h, --help                 Display this usage message"
}

/// Validates that an optional bearer token is non-empty, printable ASCII, and within bounds.
///
/// # Errors
///
/// Returns [`ServerError`] when the token is empty, exceeds [`MAX_AUTH_TOKEN_BYTES`], or
/// contains non-printable ASCII characters.
pub fn validate_auth_token(raw_token: &str) -> Result<String, ServerError> {
    if raw_token.is_empty()
        || raw_token.len() > MAX_AUTH_TOKEN_BYTES
        || raw_token.bytes().any(|byte| byte <= 0x20 || byte >= 0x7F)
    {
        return Err(ServerError::BadRequest {
            code: "invalid_auth_token",
            message: "Authentication token must be printable ASCII within the allowed length.",
        });
    }
    Ok(raw_token.to_owned())
}

/// Reads and validates the optional bearer token from `env_lookup`.
///
/// Only an unset or strictly empty (`""`) value disables bearer authentication; any non-empty
/// whitespace, control-character, or non-UTF-8 value fails closed.
fn api_token_from_lookup<F>(env_lookup: &F) -> Result<Option<String>, ServerError>
where
    F: Fn(&str) -> Option<OsString>,
{
    let Some(raw_os) = env_lookup(API_TOKEN_ENV_VAR) else {
        return Ok(None);
    };
    let Some(raw_text) = raw_os.to_str() else {
        return Err(ServerError::BadRequest {
            code: "invalid_env_encoding",
            message: "Environment configuration value must be valid UTF-8.",
        });
    };
    if raw_text.is_empty() {
        return Ok(None);
    }
    Ok(Some(validate_auth_token(raw_text)?))
}

/// Applies parsed CLI flag overrides onto `config`, returning `true` when help was requested.
fn apply_cli_arguments(
    config: &mut ServerConfig,
    arguments: &[OsString],
) -> Result<bool, ServerError> {
    let mut index: usize = 0;
    while let Some(raw_token) = arguments.get(index) {
        let next_value = arguments.get(index + 1).map(OsString::as_os_str);
        match apply_single_cli_flag(config, raw_token.as_os_str(), next_value)? {
            CliStep::Consumed(count) => index += count,
            CliStep::Help => return Ok(true),
        }
    }
    Ok(false)
}

/// Applies a standalone flag that accepts no value (`-h`, `--help`, `--no-seed`, `--stdio`).
fn apply_flag_without_value(config: &mut ServerConfig, flag: &str) -> Option<CliStep> {
    match flag {
        "-h" | "--help" => Some(CliStep::Help),
        "--no-seed" => {
            config.seed_vault_if_empty = false;
            config.explicit_seed_flag = true;
            Some(CliStep::Consumed(1))
        }
        "--stdio" => {
            config.transport = TransportMode::Stdio;
            Some(CliStep::Consumed(1))
        }
        _ => None,
    }
}

/// Applies one CLI token (supporting both `--flag value` and `--flag=value`) onto `config`.
fn apply_single_cli_flag(
    config: &mut ServerConfig,
    raw_token: &OsStr,
    next_value: Option<&OsStr>,
) -> Result<CliStep, ServerError> {
    let Some(token_text) = raw_token.to_str() else {
        return Err(unknown_cli_argument_error());
    };

    if let Some((flag, inline_value)) = token_text.split_once('=') {
        if matches!(flag, "-h" | "--help" | "--no-seed" | "--stdio") {
            return Err(ServerError::BadRequest {
                code: "unexpected_cli_value",
                message: "Command-line flag does not accept an inline value.",
            });
        }
        if !is_valued_cli_flag(flag) {
            return Err(unknown_cli_argument_error());
        }
        let non_empty = require_non_empty_inline_value(inline_value)?;
        apply_valued_cli_flag(config, flag, OsStr::new(non_empty))?;
        return Ok(CliStep::Consumed(1));
    }

    if let Some(step) = apply_flag_without_value(config, token_text) {
        return Ok(step);
    }
    if !is_valued_cli_flag(token_text) {
        return Err(unknown_cli_argument_error());
    }
    let value = require_flag_value(next_value)?;
    apply_valued_cli_flag(config, token_text, value)?;
    Ok(CliStep::Consumed(2))
}

/// Applies a validated value onto `config` for a known valued CLI option flag.
fn apply_valued_cli_flag(
    config: &mut ServerConfig,
    flag: &str,
    value: &OsStr,
) -> Result<(), ServerError> {
    match flag {
        "--auth-token" => {
            let token_text = require_utf8_value(value)?;
            config.auth_token = Some(validate_auth_token(token_text)?);
        }
        "--bind" => {
            let address_text = require_utf8_value(value)?;
            config.bind_address = parse_loopback_bind_address(address_text)?;
            config.explicit_bind_address = true;
        }
        "--config" => config.config_path = Some(parse_non_empty_os_path(value)?),
        "--core-plugins-dir" => config.core_plugins_dir = Some(parse_non_empty_os_path(value)?),
        "--data-dir" => config.data_dir = Some(parse_non_empty_os_path(value)?),
        "--frontend-dir" => config.frontend_dir = Some(parse_non_empty_os_path(value)?),
        "--transport" => {
            let transport_text = require_utf8_value(value)?;
            config.transport = transport_text.parse::<TransportMode>()?;
        }
        "--vault" => config.vault_path = Some(parse_non_empty_os_path(value)?),
        _ => return Err(unknown_cli_argument_error()),
    }
    Ok(())
}

/// Reads an optional trimmed UTF-8 environment variable, rejecting invalid UTF-8 encodings.
fn env_utf8_trimmed<F>(env_lookup: &F, key: &str) -> Result<Option<String>, ServerError>
where
    F: Fn(&str) -> Option<OsString>,
{
    let Some(raw_os) = env_lookup(key) else {
        return Ok(None);
    };
    let Some(raw_text) = raw_os.to_str() else {
        return Err(ServerError::BadRequest {
            code: "invalid_env_encoding",
            message: "Environment configuration value must be valid UTF-8.",
        });
    };
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed.to_owned()))
    }
}

/// Constructs the standardized error returned for invalid or non-loopback bind addresses.
const fn invalid_bind_address_error() -> ServerError {
    ServerError::BadRequest {
        code: "invalid_bind_address",
        message:
            "Bind address must be a valid loopback IP:port or localhost:port with a non-zero port.",
    }
}

/// Returns true when `flag` is one of the CLI options requiring a value operand.
fn is_valued_cli_flag(flag: &str) -> bool {
    matches!(
        flag,
        "--auth-token"
            | "--bind"
            | "--config"
            | "--core-plugins-dir"
            | "--data-dir"
            | "--frontend-dir"
            | "--transport"
            | "--vault"
    )
}

/// Reads an optional non-empty OS filesystem path from the environment lookup closure.
fn optional_path_from_env<F>(env_lookup: &F, key: &str) -> Result<Option<PathBuf>, ServerError>
where
    F: Fn(&str) -> Option<OsString>,
{
    let Some(raw_os) = env_lookup(key) else {
        return Ok(None);
    };
    if let Some(raw_text) = raw_os.to_str() {
        if raw_text.trim().is_empty() {
            return Ok(None);
        }
    } else if raw_os.is_empty() {
        return Ok(None);
    }
    parse_non_empty_os_path(raw_os.as_os_str()).map(Some)
}

/// Parses a boolean string (`true`/`1` or `false`/`0`).
fn parse_bool_flag(raw_value: &str) -> Result<bool, ServerError> {
    let trimmed = raw_value.trim();
    if trimmed.eq_ignore_ascii_case("true") || trimmed == "1" {
        return Ok(true);
    }
    if trimmed.eq_ignore_ascii_case("false") || trimmed == "0" {
        return Ok(false);
    }
    Err(ServerError::BadRequest {
        code: "invalid_boolean_config",
        message: "Boolean configuration value must be true or false.",
    })
}

/// Validates a non-empty OS filesystem path argument without null bytes.
fn parse_non_empty_os_path(raw_value: &OsStr) -> Result<PathBuf, ServerError> {
    if raw_value.as_encoded_bytes().contains(&0) {
        return Err(ServerError::BadRequest {
            code: "invalid_config_path",
            message: "Configured filesystem path must be non-empty and valid.",
        });
    }
    if let Some(text) = raw_value.to_str() {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(ServerError::BadRequest {
                code: "invalid_config_path",
                message: "Configured filesystem path must be non-empty and valid.",
            });
        }
        return Ok(PathBuf::from(trimmed));
    }
    if raw_value.is_empty() {
        return Err(ServerError::BadRequest {
            code: "invalid_config_path",
            message: "Configured filesystem path must be non-empty and valid.",
        });
    }
    Ok(PathBuf::from(raw_value))
}

/// Extracts the required OS value following a CLI option flag.
fn require_flag_value(next_value: Option<&OsStr>) -> Result<&OsStr, ServerError> {
    next_value.ok_or(ServerError::BadRequest {
        code: "missing_cli_value",
        message: "Command-line option is missing its required value.",
    })
}

/// Ensures an inline `--flag=value` operand is non-empty.
fn require_non_empty_inline_value(inline_value: &str) -> Result<&str, ServerError> {
    if inline_value.trim().is_empty() {
        return Err(ServerError::BadRequest {
            code: "missing_cli_value",
            message: "Command-line option is missing its required value.",
        });
    }
    Ok(inline_value)
}

/// Converts a CLI value operand into UTF-8 text for flags requiring textual values.
fn require_utf8_value(raw_value: &OsStr) -> Result<&str, ServerError> {
    raw_value.to_str().ok_or(ServerError::BadRequest {
        code: "invalid_cli_encoding",
        message: "Command-line option value must be valid UTF-8.",
    })
}

/// Constructs the standardized error returned for unrecognized CLI arguments.
const fn unknown_cli_argument_error() -> ServerError {
    ServerError::BadRequest {
        code: "unknown_cli_argument",
        message: "Unrecognized command-line argument.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_rejects_unknown_flags_missing_values_and_control_tokens() {
        assert!(ServerConfig::parse_args_and_env(["bin", "--unknown"], |_| None).is_err());
        assert!(ServerConfig::parse_args_and_env(["bin", "--bind"], |_| None).is_err());
        assert!(
            ServerConfig::parse_args_and_env(["bin", "--transport", "websocket"], |_| None)
                .is_err()
        );
        assert!(
            ServerConfig::parse_args_and_env(["bin", "--auth-token", "has space"], |_| None)
                .is_err()
        );
        assert!(ServerConfig::parse_args_and_env(["bin", "--auth-token", ""], |_| None).is_err());
        assert!(ServerConfig::parse_args_and_env(["bin", "--bind="], |_| None).is_err());
        assert!(ServerConfig::parse_args_and_env(["bin", "--vault="], |_| None).is_err());
        assert!(ServerConfig::parse_args_and_env(["bin", "--stdio=true"], |_| None).is_err());
        assert!(ServerConfig::parse_args_and_env(["bin", "--no-seed=1"], |_| None).is_err());
    }

    #[test]
    fn config_supports_inline_equals_flags_and_positional_help_semantics() {
        let outcome = ServerConfig::parse_os_args_and_env(
            [
                "bin",
                "--bind=127.0.0.1:4199",
                "--transport=stdio",
                "--vault=/tmp/inline-vault",
                "--auth-token",
                "--help",
            ],
            |_| None,
        )
        .expect("--help as token value must not trigger help");
        assert!(
            matches!(outcome, CliParseOutcome::Config(_)),
            "expected Config outcome when --help is a value operand"
        );
        if let CliParseOutcome::Config(config) = outcome {
            assert_eq!(config.bind_address.to_string(), "127.0.0.1:4199");
            assert!(config.explicit_bind_address);
            assert_eq!(config.transport, TransportMode::Stdio);
            assert_eq!(config.vault_path, Some(PathBuf::from("/tmp/inline-vault")));
            assert_eq!(config.auth_token.as_deref(), Some("--help"));
        }

        let help_outcome =
            ServerConfig::parse_os_args_and_env(["bin", "--no-seed", "--help"], |_| None)
                .expect("--help flag must return Help");
        assert_eq!(help_outcome, CliParseOutcome::Help);

        let short_help = ServerConfig::parse_os_args_and_env(["bin", "-h"], |_| None)
            .expect("-h flag must return Help");
        assert_eq!(short_help, CliParseOutcome::Help);
    }

    #[test]
    fn transport_mode_implements_display_and_from_str() {
        assert_eq!(TransportMode::Http.to_string(), "http");
        assert_eq!(TransportMode::Stdio.to_string(), "stdio");
        assert_eq!(
            "HTTP".parse::<TransportMode>().ok(),
            Some(TransportMode::Http)
        );
        assert_eq!(
            " stdio ".parse::<TransportMode>().ok(),
            Some(TransportMode::Stdio)
        );
        assert!("grpc".parse::<TransportMode>().is_err());
    }

    #[test]
    fn disable_app_plugins_env_flag_parses_truthy_and_falsy_values() {
        assert_eq!(
            DISABLE_APP_PLUGINS_ENV_VAR,
            "STRATOMICON_DISABLE_APP_PLUGINS"
        );
        for truthy in ["1", "true", "TRUE", "yes", "on"] {
            let config = ServerConfig::parse_args_and_env(["bin"], |name| {
                (name == DISABLE_APP_PLUGINS_ENV_VAR).then(|| truthy.to_owned())
            })
            .expect("truthy flag must parse");
            assert_eq!(
                config.excluded_core_plugins,
                &[EXCLUDE_REQUIRED_CORE_PLUGINS],
                "expected `{truthy}` to exclude required core plugins"
            );
        }
        for falsy in ["", "0", "false", "no", "off"] {
            let config = ServerConfig::parse_args_and_env(["bin"], |name| {
                (name == DISABLE_APP_PLUGINS_ENV_VAR).then(|| falsy.to_owned())
            })
            .expect("falsy flag must parse");
            assert!(
                config.excluded_core_plugins.is_empty(),
                "expected `{falsy}` to leave excluded_core_plugins empty"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn os_args_parser_handles_non_utf8_paths_and_rejects_non_utf8_flags_without_panicking() {
        use std::os::unix::ffi::OsStringExt;

        let non_utf8_path = OsString::from_vec(vec![b'/', b't', b'm', b'p', b'/', 0xFF, b'v']);
        let path_outcome = ServerConfig::parse_os_args_and_env(
            [
                OsString::from("bin"),
                OsString::from("--vault"),
                non_utf8_path.clone(),
            ],
            |_| None,
        )
        .expect("non-UTF-8 OS vault path must parse cleanly");
        assert!(matches!(
            path_outcome,
            CliParseOutcome::Config(config) if config.vault_path == Some(PathBuf::from(&non_utf8_path))
        ));

        let non_utf8_flag = OsString::from_vec(vec![b'-', b'-', 0xFF]);
        let flag_result =
            ServerConfig::parse_os_args_and_env([OsString::from("bin"), non_utf8_flag], |_| None);
        assert!(flag_result.is_err());
    }

    #[test]
    fn config_accepts_localhost_loopback_and_rejects_non_loopback_or_zero_port_bind_addresses() {
        assert_eq!(
            parse_loopback_bind_address("localhost:4567")
                .expect("direct localhost parse")
                .to_string(),
            "127.0.0.1:4567"
        );
        assert_eq!(
            parse_loopback_bind_address("  LoCaLhOsT:65535 ")
                .expect("trimmed mixed-case localhost parse")
                .to_string(),
            "127.0.0.1:65535"
        );
        assert_eq!(
            parse_loopback_bind_address("[::1]:3847")
                .expect("direct IPv6 loopback parse")
                .to_string(),
            "[::1]:3847"
        );

        let localhost_cli =
            ServerConfig::parse_args_and_env(["bin", "--bind", "localhost:4567"], |_| None)
                .expect("localhost:<port> must resolve via --bind");
        assert_eq!(localhost_cli.bind_address.to_string(), "127.0.0.1:4567");
        assert!(localhost_cli.explicit_bind_address);

        let uppercase_env = ServerConfig::parse_args_and_env(["bin"], |name| {
            (name == SERVER_BIND_ENV_VAR).then(|| "LOCALHOST:4568".to_owned())
        })
        .expect("case-insensitive LOCALHOST:<port> must resolve via env");
        assert_eq!(uppercase_env.bind_address.to_string(), "127.0.0.1:4568");

        let ipv6_loopback =
            ServerConfig::parse_args_and_env(["bin", "--bind", "[::1]:4569"], |_| None)
                .expect("IPv6 loopback [::1]:<port> must be accepted");
        assert_eq!(ipv6_loopback.bind_address.to_string(), "[::1]:4569");

        assert!(parse_loopback_bind_address("").is_err());
        assert!(parse_loopback_bind_address("   ").is_err());
        assert!(ServerConfig::parse_args_and_env(["bin", "--bind", ""], |_| None).is_err());

        for rejected in [
            "0.0.0.0:3847",
            "192.168.1.5:3847",
            "[::]:3847",
            "127.0.0.1:0",
            "[::1]:0",
            "localhost:0",
            "localhost:0080",
            "localhost:+3847",
            "localhost:99999",
            "example.com:3847",
            "127.0.0.2:3847",
            "127.255.255.254:3847",
            "[::1%1]:3847",
            "127.0.0.1:0080",
            "[::1]:0080",
        ] {
            assert!(
                parse_loopback_bind_address(rejected).is_err(),
                "expected parse_loopback_bind_address(`{rejected}`) to fail"
            );
            assert!(
                ServerConfig::parse_args_and_env(["bin", "--bind", rejected], |_| None).is_err(),
                "expected --bind `{rejected}` to be rejected"
            );
            assert!(
                ServerConfig::parse_args_and_env(["bin"], |name| {
                    (name == SERVER_BIND_ENV_VAR).then(|| rejected.to_owned())
                })
                .is_err(),
                "expected {SERVER_BIND_ENV_VAR}=`{rejected}` to be rejected"
            );
        }
    }

    #[test]
    fn api_token_env_rejects_non_empty_whitespace_and_control_only_values_fail_closed() {
        for malformed in ["   ", "\t", "\r\n", "\x0b", "\x0c", "\u{0085}"] {
            let parsed = ServerConfig::parse_args_and_env(["stratomicon-server"], |name| {
                (name == API_TOKEN_ENV_VAR).then(|| malformed.to_owned())
            });
            assert!(
                parsed.is_err(),
                "non-empty malformed {API_TOKEN_ENV_VAR}={malformed:?} must fail closed instead of disabling auth: {parsed:?}"
            );
        }

        for wrapped_control in [
            "\x0bsecret",
            "secret\x0c",
            "\u{0085}secret",
            " secret",
            "secret ",
            "\tsecret\n",
        ] {
            assert!(
                validate_auth_token(wrapped_control).is_err(),
                "validate_auth_token must reject leading/trailing whitespace and control bytes in {wrapped_control:?}"
            );
            let env_parsed = ServerConfig::parse_args_and_env(["stratomicon-server"], |name| {
                (name == API_TOKEN_ENV_VAR).then(|| wrapped_control.to_owned())
            });
            assert!(
                env_parsed.is_err(),
                "{API_TOKEN_ENV_VAR}={wrapped_control:?} must fail closed: {env_parsed:?}"
            );
        }

        // Unset and strictly empty env values leave authentication disabled.
        let unset = ServerConfig::parse_args_and_env(["stratomicon-server"], |_| None)
            .expect("unset token must parse");
        assert_eq!(unset.auth_token, None);

        let empty = ServerConfig::parse_args_and_env(["stratomicon-server"], |name| {
            (name == API_TOKEN_ENV_VAR).then(String::new)
        })
        .expect("strictly empty token env must disable auth");
        assert_eq!(empty.auth_token, None);
    }

    #[test]
    fn data_dir_parses_from_env_and_cli_override() {
        let from_env = ServerConfig::parse_args_and_env(["stratomicon-server"], |name| {
            (name == DATA_DIR_ENV_VAR).then(|| "/var/lib/stratomicon-env".to_owned())
        })
        .expect("parse STRATOMICON_DATA_DIR");
        assert_eq!(
            from_env.data_dir,
            Some(PathBuf::from("/var/lib/stratomicon-env"))
        );

        let from_cli = ServerConfig::parse_args_and_env(
            ["stratomicon-server", "--data-dir", "/tmp/stratomicon-cli"],
            |name| (name == DATA_DIR_ENV_VAR).then(|| "/var/lib/stratomicon-env".to_owned()),
        )
        .expect("CLI --data-dir overrides env");
        assert_eq!(
            from_cli.data_dir,
            Some(PathBuf::from("/tmp/stratomicon-cli"))
        );
    }
}
