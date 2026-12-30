// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entry point binary for the Stratomicon HTTP API and MCP server.

#![forbid(unsafe_code)]

use std::env;
use std::ffi::OsString;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process;

use stratomicon_core::{ConfigScope, ConfigValue, RuntimeMode};
use stratomicon_server::config::{
    parse_loopback_bind_address, usage_text, CliParseOutcome, ServerConfig, TransportMode,
};
use stratomicon_server::error::ServerError;
use stratomicon_server::security::read_vault_shared_seed_starter_vault;
use stratomicon_server::{run_http_server, run_stdio_server, ServerState};

/// Runs the standalone Stratomicon HTTP/MCP server process, exiting non-zero on startup failure.
#[tokio::main]
async fn main() {
    if let Err(error) = try_run().await {
        eprintln!("[error][transport] {error}");
        process::exit(1);
    }
}

/// Converts a configured startup vault path into UTF-8, failing closed on non-UTF-8 OS paths.
fn require_utf8_vault_path(vault_path: &Path) -> Result<&str, ServerError> {
    vault_path.to_str().ok_or(ServerError::BadRequest {
        code: "invalid_config_path",
        message: "Configured vault path must be valid UTF-8.",
    })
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
    if config.config_path.is_none() {
        if let Some(vault_path) = config.vault_path.as_deref() {
            if let Some(vault_shared_seed) = read_vault_shared_seed_starter_vault(vault_path) {
                return vault_shared_seed;
            }
        }
    }
    let Ok(scope) = ConfigScope::module("core") else {
        return config.seed_vault_if_empty;
    };
    match state.core().get_config_option(&scope, "seed_starter_vault") {
        Ok(Some(ConfigValue::Bool(enabled))) => enabled,
        _ => config.seed_vault_if_empty,
    }
}

/// Resolves the default device-local application storage root for standalone server runs when
/// neither `--config` nor `STRATOMICON_CONFIG_PATH` is set.
fn resolve_standalone_local_data_dir<F>(explicit: Option<&Path>, env_lookup: F) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<OsString>,
{
    if let Some(directory) = explicit {
        return Some(directory.to_path_buf());
    }
    #[cfg(windows)]
    {
        if let Some(local_app_data) = env_lookup("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_app_data);
            if candidate.is_absolute() {
                return Some(candidate.join("stratomicon"));
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(xdg_data_home) = env_lookup("XDG_DATA_HOME") {
            let candidate = PathBuf::from(xdg_data_home);
            if candidate.is_absolute() {
                return Some(candidate.join("stratomicon"));
            }
        }
        if let Some(home) = env_lookup("HOME") {
            let candidate = PathBuf::from(home);
            if candidate.is_absolute() {
                return Some(candidate.join(".local").join("share").join("stratomicon"));
            }
        }
    }
    None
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
    } else if let Some(local_data_dir) =
        resolve_standalone_local_data_dir(config.data_dir.as_deref(), |key| env::var_os(key))
    {
        state.configure_local_data_dir(&local_data_dir)?;
    }

    if let Some(core_plugins_dir) = resolve_core_plugins_dir(config.core_plugins_dir.as_deref()) {
        if !config.excluded_core_plugins.is_empty() {
            eprintln!(
                "[info][plugin] Skipping mandatory bundled core plugins because STRATOMICON_DISABLE_APP_PLUGINS is set."
            );
        }
        match state
            .configure_core_plugins_dir_excluding(&core_plugins_dir, config.excluded_core_plugins)
        {
            Ok(count) => eprintln!("[info][plugin] Loaded {count} bundled Core plugin(s)."),
            Err(error) => eprintln!("[warn][plugin] Failed to load Core plugins: {error}"),
        }
    }

    let startup_vault_path = config
        .vault_path
        .as_deref()
        .map(require_utf8_vault_path)
        .transpose()?;
    let seed_if_empty = resolve_effective_seed_flag(&config, &state);
    if let Some(vault_path_text) = startup_vault_path {
        let snapshot = state.open_vault(Some(vault_path_text), seed_if_empty)?;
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
                    tier: None,
                },
                "bind_address",
                &json!("localhost:4567"),
            )
            .expect("set localhost bind_address in config.nom");

        let resolved =
            resolve_effective_bind_address(&config, &state).expect("resolve bind address");
        assert_eq!(resolved.to_string(), "127.0.0.1:4567");
    }

    #[test]
    fn resolve_effective_seed_flag_honors_vault_shared_config_and_ignores_vault_device_tier() {
        use std::fs;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static SEED_TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = SEED_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let vault_shared_dir = env::temp_dir().join(format!(
            "stratomicon-main-seed-shared-{}-{nanos}-{sequence}",
            process::id()
        ));
        let meta_dir = vault_shared_dir.join(".stratomicon");
        fs::create_dir_all(&meta_dir).expect("create .stratomicon");
        fs::write(
            meta_dir.join("config.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier vault_shared\n\n",
                "    core 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        seed_starter_vault false\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write vault_shared config.nom");

        let config = ServerConfig::parse_args_and_env(
            [
                "stratomicon-server",
                "--vault",
                vault_shared_dir.to_str().expect("utf8 path"),
            ],
            |_| None,
        )
        .expect("parse args");
        let state = ServerState::new(RuntimeMode::LocalVault);
        assert!(
            !resolve_effective_seed_flag(&config, &state),
            "tier vault_shared core.seed_starter_vault false must suppress seeding before open_vault"
        );

        // Explicit CLI/env override still wins over vault_shared config.nom.
        let explicit_true = ServerConfig::parse_args_and_env(
            [
                "stratomicon-server",
                "--vault",
                vault_shared_dir.to_str().expect("utf8 path"),
            ],
            |name| (name == "STRATOMICON_SEED_VAULT").then(|| "true".to_owned()),
        )
        .expect("parse args with env");
        assert!(
            resolve_effective_seed_flag(&explicit_true, &state),
            "explicit STRATOMICON_SEED_VAULT=true must override vault_shared config.nom"
        );

        // A tier device config planted inside <vault>/.stratomicon/config.nom without --config
        // must be ignored per STRAT-CONFIG-003.
        let vault_device_dir = env::temp_dir().join(format!(
            "stratomicon-main-seed-device-{}-{nanos}-{sequence}",
            process::id()
        ));
        let device_meta = vault_device_dir.join(".stratomicon");
        fs::create_dir_all(&device_meta).expect("create device .stratomicon");
        fs::write(
            device_meta.join("config.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    core 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        seed_starter_vault false\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write untrusted tier device config.nom");

        let untrusted_config = ServerConfig::parse_args_and_env(
            [
                "stratomicon-server",
                "--vault",
                vault_device_dir.to_str().expect("utf8 path"),
            ],
            |_| None,
        )
        .expect("parse untrusted vault args");
        assert!(
            resolve_effective_seed_flag(&untrusted_config, &state),
            "untrusted tier device config inside vault must be ignored when --config is omitted"
        );

        let _ = fs::remove_dir_all(&vault_shared_dir);
        let _ = fs::remove_dir_all(&vault_device_dir);
    }

    #[cfg(unix)]
    #[test]
    fn require_utf8_vault_path_rejects_non_utf8_os_paths() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let non_utf8_path =
            PathBuf::from(OsString::from_vec(vec![b'/', b't', b'm', b'p', b'/', 0xFF]));
        let outcome = require_utf8_vault_path(&non_utf8_path);
        assert!(
            matches!(
                outcome,
                Err(ServerError::BadRequest {
                    code: "invalid_config_path",
                    ..
                })
            ),
            "non-UTF-8 startup vault path must fail closed: {outcome:?}"
        );
    }

    #[test]
    fn resolve_standalone_local_data_dir_prefers_explicit_then_platform_default() {
        let explicit = PathBuf::from("/tmp/explicit-stratomicon-data");
        assert_eq!(
            resolve_standalone_local_data_dir(Some(&explicit), |_| None),
            Some(explicit.clone())
        );

        #[cfg(not(windows))]
        {
            assert_eq!(
                resolve_standalone_local_data_dir(None, |key| {
                    (key == "XDG_DATA_HOME").then(|| OsString::from("/tmp/xdg-data"))
                }),
                Some(PathBuf::from("/tmp/xdg-data/stratomicon"))
            );
            assert_eq!(
                resolve_standalone_local_data_dir(None, |key| {
                    (key == "XDG_DATA_HOME").then(|| OsString::from("relative/xdg"))
                }),
                None
            );
            assert_eq!(
                resolve_standalone_local_data_dir(None, |key| {
                    (key == "HOME").then(|| OsString::from("/home/tester"))
                }),
                Some(PathBuf::from("/home/tester/.local/share/stratomicon"))
            );
        }

        #[cfg(windows)]
        {
            assert_eq!(
                resolve_standalone_local_data_dir(None, |key| {
                    (key == "LOCALAPPDATA")
                        .then(|| OsString::from("C:\\Users\\Tester\\AppData\\Local"))
                }),
                Some(PathBuf::from(
                    "C:\\Users\\Tester\\AppData\\Local\\stratomicon"
                ))
            );
            assert_eq!(
                resolve_standalone_local_data_dir(None, |key| {
                    (key == "LOCALAPPDATA").then(|| OsString::from("relative\\local"))
                }),
                None
            );
        }
    }
}
