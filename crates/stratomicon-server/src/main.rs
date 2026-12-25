// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entry point binary for the Stratomicon HTTP API and MCP server.

#![forbid(unsafe_code)]

use std::env;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process;

use stratomicon_core::{ConfigScope, ConfigValue, RuntimeMode};
use stratomicon_server::config::{
    parse_loopback_bind_address, usage_text, CliParseOutcome, ServerConfig, TransportMode,
};
use stratomicon_server::error::ServerError;
use stratomicon_server::{run_http_server, run_stdio_server, ServerState};

/// Runs the standalone Stratomicon HTTP/MCP server process, exiting non-zero on startup failure.
#[tokio::main]
async fn main() {
    if let Err(error) = try_run().await {
        eprintln!("[error][transport] {error}");
        process::exit(1);
    }
}

/// Resolves the bundled Core plugins directory from explicit config, binary sibling, or workspace fallback.
fn resolve_core_plugins_dir(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(directory) = explicit {
        if directory.is_dir() {
            return Some(directory.to_path_buf());
        }
    }

    if let Ok(executable_path) = env::current_exe() {
        if let Some(executable_directory) = executable_path.parent() {
            let adjacent = executable_directory.join("plugins").join("core");
            if adjacent.is_dir() {
                return Some(adjacent);
            }
        }
    }

    let workspace_dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    if workspace_dev.is_dir() {
        return Some(workspace_dev);
    }

    None
}

/// Resolves effective HTTP bind address (CLI/env override > `config.nom` > built-in default).
fn resolve_effective_bind_address(
    config: &ServerConfig,
    state: &ServerState,
) -> Result<SocketAddr, ServerError> {
    if config.explicit_bind_address {
        return Ok(config.bind_address);
    }
    let scope = ConfigScope::module("server")?;
    if let Some(ConfigValue::String(raw_address)) =
        state.core().get_config_option(&scope, "bind_address")?
    {
        if let Ok(parsed) = parse_loopback_bind_address(&raw_address) {
            return Ok(parsed);
        }
    }
    Ok(config.bind_address)
}

/// Resolves effective vault seeding preference (CLI/env override > `config.nom` > default `true`).
fn resolve_effective_seed_flag(config: &ServerConfig, state: &ServerState) -> bool {
    if config.explicit_seed_flag {
        return config.seed_vault_if_empty;
    }
    let Ok(scope) = ConfigScope::module("core") else {
        return config.seed_vault_if_empty;
    };
    match state.core().get_config_option(&scope, "seed_starter_vault") {
        Ok(Some(ConfigValue::Bool(enabled))) => enabled,
        _ => config.seed_vault_if_empty,
    }
}

/// Initializes [`ServerState`] from CLI/environment/`config.nom` and runs the selected transport.
async fn try_run() -> Result<(), ServerError> {
    let config = match ServerConfig::parse_process()? {
        CliParseOutcome::Help => {
            eprintln!("{}", usage_text());
            return Ok(());
        }
        CliParseOutcome::Config(config) => *config,
    };
    let state = ServerState::new(RuntimeMode::LocalVault)
        .with_auth_token(config.auth_token.clone())
        .with_default_vault_path(config.vault_path.clone())
        .with_frontend_dir(config.frontend_dir.clone());

    if let Some(config_path) = config.config_path.as_deref() {
        let _ = state.configure_config_path(config_path)?;
        eprintln!("[info][core] Loaded configuration from config.nom.");
    }

    if let Some(core_plugins_dir) = resolve_core_plugins_dir(config.core_plugins_dir.as_deref()) {
        if !config.excluded_core_plugins.is_empty() {
            eprintln!(
                "[info][plugin] Skipping bundled core plugins matching `app-*` because STRATOMICON_DISABLE_APP_PLUGINS is set."
            );
        }
        match state
            .configure_core_plugins_dir_excluding(&core_plugins_dir, config.excluded_core_plugins)
        {
            Ok(count) => eprintln!("[info][plugin] Loaded {count} bundled Core plugin(s)."),
            Err(error) => eprintln!("[warn][plugin] Failed to load Core plugins: {error}"),
        }
    }

    let seed_if_empty = resolve_effective_seed_flag(&config, &state);
    if let Some(vault_path) = config.vault_path.as_deref() {
        let vault_path_text = vault_path.to_string_lossy();
        let snapshot = state.open_vault(Some(&vault_path_text), seed_if_empty)?;
        eprintln!(
            "[info][core] Opened vault ({} entities, {} files).",
            snapshot.stats.entity_count,
            snapshot.files.len()
        );
    }

    match config.transport {
        TransportMode::Http => {
            let bind_address = resolve_effective_bind_address(&config, &state)?;
            run_http_server(bind_address, state).await
        }
        TransportMode::Stdio => run_stdio_server(state).await,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use stratomicon_protocol::ConfigScopeDto;

    use super::*;

    #[test]
    fn resolve_effective_bind_address_resolves_localhost_from_config_nom() {
        let config = ServerConfig::parse_args_and_env(["stratomicon-server"], |_| None)
            .expect("default config");
        let state = ServerState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .set_config_option(
                ConfigScopeDto {
                    kind: "module".to_owned(),
                    name: "server".to_owned(),
                },
                "bind_address",
                &json!("localhost:4567"),
            )
            .expect("set localhost bind_address in config.nom");

        let resolved =
            resolve_effective_bind_address(&config, &state).expect("resolve bind address");
        assert_eq!(resolved.to_string(), "127.0.0.1:4567");
    }
}
