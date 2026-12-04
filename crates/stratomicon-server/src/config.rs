// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! CLI argument and environment variable configuration for `stratomicon-server`.

use std::env;
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;

use crate::error::ServerError;

/// Environment variable configuring an optional bearer token for HTTP and MCP endpoints.
pub const API_TOKEN_ENV_VAR: &str = "STRATOMICON_API_TOKEN";

/// Environment variable configuring an explicit `config.nom` path.
pub const CONFIG_PATH_ENV_VAR: &str = "STRATOMICON_CONFIG_PATH";

/// Environment variable overriding the bundled Core plugins directory path.
pub const CORE_PLUGINS_DIR_ENV_VAR: &str = "STRATOMICON_CORE_PLUGINS_DIR";

/// Default local loopback socket address used by the HTTP API and Streamable HTTP MCP server.
pub const DEFAULT_BIND_ADDRESS: &str = "127.0.0.1:3847";

/// Environment variable disabling all bundled `app-*` Core UI plugins in bare App Shell skeleton mode.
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

/// Prefix pattern excluding all bundled `app-*` Core UI plugins in bare App Shell skeleton mode.
const APP_PLUGINS_EXCLUSION_PATTERN: &str = "app-*";

/// Default loopback TCP port bound when no bind address is configured.
const DEFAULT_PORT: u16 = 3847;

/// Server startup configuration parsed from CLI flags and environment variables.
#[derive(Clone, Eq, PartialEq)]
pub struct ServerConfig {
    /// Optional bearer token protecting HTTP API and MCP endpoints.
    pub auth_token: Option<String>,
    /// Local socket address bound in HTTP transport mode.
    pub bind_address: SocketAddr,
    /// Optional explicit `config.nom` path overriding vault-local configuration discovery.
    pub config_path: Option<PathBuf>,
    /// Optional directory containing bundled Core plugins.
    pub core_plugins_dir: Option<PathBuf>,
    /// Static Core plugin exclusion patterns (such as `&["app-*"]` when `STRATOMICON_DISABLE_APP_PLUGINS` is set).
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
    /// Returns [`ServerError`] when flags, socket address, or token bounds are invalid.
    pub fn from_process() -> Result<Self, ServerError> {
        Self::parse_args_and_env(env::args(), |name| env::var(name).ok())
    }

    /// Parses configuration from explicit arguments and an environment lookup closure.
    ///
    /// # Errors
    ///
    /// Returns [`ServerError`] when flags, socket address, or token bounds are invalid.
    pub fn parse_args_and_env<I, S, F>(arguments: I, env_lookup: F) -> Result<Self, ServerError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
        F: Fn(&str) -> Option<String>,
    {
        let mut config = Self::from_env(&env_lookup)?;
        let raw_arguments: Vec<String> = arguments
            .into_iter()
            .skip(1)
            .map(|entry| entry.as_ref().to_owned())
            .collect();
        apply_cli_arguments(&mut config, &raw_arguments)?;
        Ok(config)
    }

    /// Builds baseline configuration populated from environment variables.
    fn from_env<F>(env_lookup: &F) -> Result<Self, ServerError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let (bind_address, explicit_bind_address) = match env_lookup(SERVER_BIND_ENV_VAR) {
            Some(raw_value) if !raw_value.trim().is_empty() => {
                (parse_bind_address(&raw_value)?, true)
            }
            _ => (
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), DEFAULT_PORT),
                false,
            ),
        };
        let auth_token = match env_lookup(API_TOKEN_ENV_VAR) {
            Some(raw_value) if !raw_value.trim().is_empty() => {
                Some(validate_auth_token(&raw_value)?)
            }
            _ => None,
        };
        let transport = match env_lookup(SERVER_TRANSPORT_ENV_VAR) {
            Some(raw_value) if !raw_value.trim().is_empty() => parse_transport_mode(&raw_value)?,
            _ => TransportMode::Http,
        };
        let (seed_vault_if_empty, explicit_seed_flag) = match env_lookup(SEED_VAULT_ENV_VAR) {
            Some(raw_value) if !raw_value.trim().is_empty() => (parse_bool_flag(&raw_value)?, true),
            _ => (true, false),
        };

        let excluded_core_plugins: &'static [&'static str] =
            if is_truthy_env_flag(env_lookup(DISABLE_APP_PLUGINS_ENV_VAR).as_deref()) {
                &[APP_PLUGINS_EXCLUSION_PATTERN]
            } else {
                &[]
            };

        Ok(Self {
            auth_token,
            bind_address,
            config_path: optional_path_from_env(env_lookup, CONFIG_PATH_ENV_VAR),
            core_plugins_dir: optional_path_from_env(env_lookup, CORE_PLUGINS_DIR_ENV_VAR),
            excluded_core_plugins,
            explicit_bind_address,
            explicit_seed_flag,
            frontend_dir: optional_path_from_env(env_lookup, FRONTEND_DIR_ENV_VAR),
            seed_vault_if_empty,
            transport,
            vault_path: optional_path_from_env(env_lookup, VAULT_PATH_ENV_VAR),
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

/// Returns concise CLI usage text written to stderr on `--help`.
#[must_use]
pub const fn usage_text() -> &'static str {
    "Usage: stratomicon-server [OPTIONS]\n\
     Options:\n\
       --bind <ADDR>              HTTP bind address (default: 127.0.0.1:3847 or config.nom)\n\
       --config <PATH>            Explicit config.nom file path\n\
       --vault <PATH>             Vault directory to open at startup\n\
       --core-plugins-dir <PATH>  Directory containing bundled Core plugins\n\
       --frontend-dir <PATH>      Optional static frontend directory for local browser debug\n\
       --auth-token <TOKEN>       Optional Bearer token required by HTTP API and MCP\n\
       --no-seed                  Do not seed starter .nom files when opening an empty vault\n\
       --stdio                    Run MCP over newline-delimited JSON-RPC stdio\n\
       --transport <http|stdio>   Select transport mode (default: http)\n\
       -h, --help                 Display this usage message"
}

/// Applies parsed CLI flag overrides onto `config`.
fn apply_cli_arguments(config: &mut ServerConfig, arguments: &[String]) -> Result<(), ServerError> {
    let mut index: usize = 0;
    while index < arguments.len() {
        let flag = arguments[index].as_str();
        let consumed = apply_single_cli_flag(config, flag, arguments.get(index + 1))?;
        index += consumed;
    }
    Ok(())
}

/// Applies one CLI flag (and optional following value) and returns the number of consumed tokens.
fn apply_single_cli_flag(
    config: &mut ServerConfig,
    flag: &str,
    next_value: Option<&String>,
) -> Result<usize, ServerError> {
    match flag {
        "--no-seed" => {
            config.seed_vault_if_empty = false;
            config.explicit_seed_flag = true;
            Ok(1)
        }
        "--stdio" => {
            config.transport = TransportMode::Stdio;
            Ok(1)
        }
        "--auth-token" => {
            let value = require_flag_value(next_value)?;
            config.auth_token = Some(validate_auth_token(value)?);
            Ok(2)
        }
        "--bind" => {
            let value = require_flag_value(next_value)?;
            config.bind_address = parse_bind_address(value)?;
            config.explicit_bind_address = true;
            Ok(2)
        }
        "--config" => {
            let value = require_flag_value(next_value)?;
            config.config_path = Some(parse_non_empty_path(value)?);
            Ok(2)
        }
        "--core-plugins-dir" => {
            let value = require_flag_value(next_value)?;
            config.core_plugins_dir = Some(parse_non_empty_path(value)?);
            Ok(2)
        }
        "--frontend-dir" => {
            let value = require_flag_value(next_value)?;
            config.frontend_dir = Some(parse_non_empty_path(value)?);
            Ok(2)
        }
        "--transport" => {
            let value = require_flag_value(next_value)?;
            config.transport = parse_transport_mode(value)?;
            Ok(2)
        }
        "--vault" => {
            let value = require_flag_value(next_value)?;
            config.vault_path = Some(parse_non_empty_path(value)?);
            Ok(2)
        }
        _ => Err(ServerError::BadRequest {
            code: "unknown_cli_argument",
            message: "Unrecognized command-line argument.",
        }),
    }
}

/// Returns true when an environment variable value is an explicit truthy flag (`1`, `true`, `yes`, `on`).
fn is_truthy_env_flag(raw_value: Option<&str>) -> bool {
    let Some(trimmed) = raw_value.map(str::trim) else {
        return false;
    };
    trimmed == "1"
        || trimmed.eq_ignore_ascii_case("true")
        || trimmed.eq_ignore_ascii_case("yes")
        || trimmed.eq_ignore_ascii_case("on")
}

/// Reads an optional non-empty filesystem path from the environment lookup closure.
fn optional_path_from_env<F>(env_lookup: &F, key: &str) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    env_lookup(key).and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(PathBuf::from(trimmed))
        }
    })
}

/// Parses a `host:port` socket address string.
fn parse_bind_address(raw_value: &str) -> Result<SocketAddr, ServerError> {
    raw_value
        .trim()
        .parse::<SocketAddr>()
        .map_err(|_| ServerError::BadRequest {
            code: "invalid_bind_address",
            message: "Bind address must be a valid IP:port socket address.",
        })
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

/// Validates a non-empty CLI path argument without null bytes.
fn parse_non_empty_path(raw_value: &str) -> Result<PathBuf, ServerError> {
    let trimmed = raw_value.trim();
    if trimmed.is_empty() || trimmed.as_bytes().contains(&0) {
        return Err(ServerError::BadRequest {
            code: "invalid_config_path",
            message: "Configured filesystem path must be non-empty and valid.",
        });
    }
    Ok(PathBuf::from(trimmed))
}

/// Parses a transport mode string (`http` or `stdio`).
fn parse_transport_mode(raw_value: &str) -> Result<TransportMode, ServerError> {
    let trimmed = raw_value.trim();
    if trimmed.eq_ignore_ascii_case("http") {
        return Ok(TransportMode::Http);
    }
    if trimmed.eq_ignore_ascii_case("stdio") {
        return Ok(TransportMode::Stdio);
    }
    Err(ServerError::BadRequest {
        code: "invalid_transport_mode",
        message: "Transport mode must be either http or stdio.",
    })
}

/// Extracts the required value following a CLI option flag.
fn require_flag_value(next_value: Option<&String>) -> Result<&str, ServerError> {
    next_value
        .map(String::as_str)
        .ok_or(ServerError::BadRequest {
            code: "missing_cli_value",
            message: "Command-line option is missing its required value.",
        })
}

/// Validates that an optional bearer token is non-empty, printable ASCII, and within bounds.
fn validate_auth_token(raw_token: &str) -> Result<String, ServerError> {
    let trimmed = raw_token.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_AUTH_TOKEN_BYTES
        || trimmed.bytes().any(|byte| byte <= 0x20 || byte >= 0x7F)
    {
        return Err(ServerError::BadRequest {
            code: "invalid_auth_token",
            message: "Authentication token must be printable ASCII within the allowed length.",
        });
    }
    Ok(trimmed.to_owned())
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
                &[APP_PLUGINS_EXCLUSION_PATTERN],
                "expected `{truthy}` to exclude app-* core plugins"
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
}
