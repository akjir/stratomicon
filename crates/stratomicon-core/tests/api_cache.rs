// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for Stratomicon's central Cache API (`LOCAL_CACHE` persistent and
//! `LOCAL_TEMP` session-ephemeral partitions), permission gating, cross-plugin isolation,
//! vault-epoch guards, vault-removal cleanup, and WASM ABI `v2` bounded cache prefetch/mutations.

#![forbid(unsafe_code)]

use std::fs;
use std::io;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{json, Value as JsonValue};
use stratomicon_core::{
    encode_base64, CacheClearScope, CacheScope, CoreApi, CoreError, PluginError, RuntimeMode,
    SimulatedClock, StorageRoots, SyncDecision, SyncHookContext, WasmEngine,
    MAX_CACHE_ENTRY_BYTES_EXTERNAL,
};
use stratomicon_plugin::{WasmFileInput, WasmModuleCacheKey, WasmPluginInfo, WasmSandboxLimits};

use crate::common;

/// Recording mock [`WasmEngine`] inspecting host-injected `"cache"` payloads and returning
/// configurable guest `"cacheMutations"` responses without needing compiled `.wasm` fixtures.
struct RecordingCacheWasmEngine {
    captured_payloads: Mutex<Vec<JsonValue>>,
    next_response: Mutex<JsonValue>,
}

impl RecordingCacheWasmEngine {
    fn new(next_response: JsonValue) -> Self {
        Self {
            captured_payloads: Mutex::new(Vec::new()),
            next_response: Mutex::new(next_response),
        }
    }

    fn set_next_response(&self, response: JsonValue) {
        *self
            .next_response
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = response;
    }

    fn take_payloads(&self) -> Vec<JsonValue> {
        std::mem::take(
            &mut *self
                .captured_payloads
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        )
    }
}

impl WasmEngine for RecordingCacheWasmEngine {
    fn invoke_command(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module: &mut dyn FnMut() -> Result<Vec<u8>, PluginError>,
        _command: &str,
        payload: &JsonValue,
        _file_input: &WasmFileInput,
        _limits: &WasmSandboxLimits,
    ) -> Result<JsonValue, PluginError> {
        self.captured_payloads
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(payload.clone());
        Ok(self
            .next_response
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone())
    }

    fn invoke_sync_hook(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module: &mut dyn FnMut() -> Result<Vec<u8>, PluginError>,
        _context: &SyncHookContext,
        _limits: &WasmSandboxLimits,
    ) -> Result<SyncDecision, PluginError> {
        Ok(SyncDecision::AcceptLocal)
    }

    fn plugin_info(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module: &mut dyn FnMut() -> Result<Vec<u8>, PluginError>,
        _limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError> {
        Ok(WasmPluginInfo {
            abi_version: 2,
            commands: vec!["run".to_owned()],
            hooks: Vec::new(),
            plugin_id: "recording-cache-wasm".to_owned(),
            version: "0.1.0".to_owned(),
        })
    }
}

fn seed_external_cache_plugin(
    vault_dir: &Path,
    plugin_id: &str,
    entity_id: &str,
    permissions_line: &str,
    include_wasm: bool,
) -> io::Result<()> {
    let dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join(plugin_id);
    fs::create_dir_all(&dir)?;
    let wasm_block = if include_wasm {
        "    wasm wasm-main 2026-12-31T00:00:00Z {\n        path \"tool.wasm\"\n        mode optional\n        commands run\n    }\n"
    } else {
        ""
    };
    let manifest = format!(
        concat!(
            "NOM 1.0.0\n\n",
            "plugin {entity_id} 2026-12-31T00:00:00Z {{\n",
            "    plugin_spec 0.5.0\n",
            "    id {plugin_id}\n",
            "    name \"{plugin_id}\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions {permissions_line}\n",
            "{wasm_block}",
            "}}\n"
        ),
        entity_id = entity_id,
        plugin_id = plugin_id,
        permissions_line = permissions_line,
        wasm_block = wasm_block,
    );
    fs::write(dir.join("plugin.nom"), manifest)?;
    if include_wasm {
        fs::write(dir.join("tool.wasm"), b"\0asm\x01\0\0\0")?;
    }
    Ok(())
}

#[test]
fn cache_api_enforces_os_root_segregation_permissions_isolation_quotas_and_vault_cleanup() {
    let workspace = common::unique_temp_vault("cache-api-e2e");
    let app_data = workspace.join("local-app-data");
    let cache_root = workspace.join("local-cache");
    let temp_root = workspace.join("local-temp");
    let thumb_root = workspace.join("local-thumbs");
    let vault_dir = workspace.join("vault-alpha");
    fs::create_dir_all(&vault_dir).expect("create vault-alpha");

    seed_external_cache_plugin(
        &vault_dir,
        "alpha-cache",
        "7aLpHaCa01",
        "cache:read cache:write",
        false,
    )
    .expect("seed alpha-cache");
    seed_external_cache_plugin(
        &vault_dir,
        "beta-cache",
        "7bEtACa002",
        "cache:read cache:write",
        false,
    )
    .expect("seed beta-cache");
    seed_external_cache_plugin(
        &vault_dir,
        "read-only-cache",
        "7rEaDCa003",
        "cache:read",
        false,
    )
    .expect("seed read-only-cache");
    seed_external_cache_plugin(
        &vault_dir,
        "no-cache-perm",
        "7nOcAcH004",
        "file:read",
        false,
    )
    .expect("seed no-cache-perm");

    let roots = StorageRoots::new(
        app_data.clone(),
        cache_root.clone(),
        temp_root.clone(),
        thumb_root.clone(),
    )
    .expect("construct explicit OS storage roots");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_storage_roots(roots)
        .expect("configure storage roots");
    let _ = core
        .configure_settings_path(&app_data.join("settings.json"))
        .expect("attach device settings.json");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault-alpha");

    let vault_id = core
        .list_vaults()
        .active_vault_id
        .expect("registered active vault id");
    let epoch = core.vault_epoch();

    // 1. Core internal subsystem cache routes strictly to LOCAL_CACHE / LOCAL_TEMP (never .stratomicon).
    let core_meta = core
        .core_cache_put(
            "indexer",
            CacheScope::Persistent,
            "ast:v1",
            Some("application/octet-stream"),
            b"compiled-ast-bytes",
        )
        .expect("core persistent put");
    assert_eq!(core_meta.key, "ast:v1");
    assert_eq!(core_meta.size_bytes, 18);
    assert!(
        cache_root
            .join("vaults")
            .join(&vault_id)
            .join("core")
            .join("indexer")
            .is_dir(),
        "core persistent cache must reside under LOCAL_CACHE/vaults/<id>/core/<subsystem>"
    );
    assert!(
        !vault_dir.join(".stratomicon").join("cache").exists(),
        "Cache API must NEVER write into <vault>/.stratomicon"
    );

    let core_loaded = core
        .core_cache_get("indexer", CacheScope::Persistent, "ast:v1")
        .expect("core get")
        .expect("core entry present");
    assert_eq!(core_loaded.data, b"compiled-ast-bytes");

    // 2. Permission enforcement: missing cache:read / cache:write must fail with PermissionDenied.
    assert!(matches!(
        core.plugin_cache_get("no-cache-perm", CacheScope::Persistent, "k1"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "cache:read"
        }))
    ));
    assert!(matches!(
        core.plugin_cache_put(
            "read-only-cache",
            CacheScope::Persistent,
            "k1",
            None,
            b"blocked",
            Some(epoch)
        ),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "cache:write"
        }))
    ));
    assert!(matches!(
        core.plugin_cache_delete("read-only-cache", CacheScope::Persistent, "k1", Some(epoch)),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "cache:write"
        }))
    ));
    assert!(matches!(
        core.plugin_cache_clear("read-only-cache", CacheClearScope::Persistent, Some(epoch)),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "cache:write"
        }))
    ));

    // 3. Cross-plugin isolation across Persistent and Temp scopes.
    let _ = core
        .plugin_cache_put(
            "alpha-cache",
            CacheScope::Persistent,
            "shared-key",
            Some("text/plain"),
            b"alpha-secret-payload",
            Some(epoch),
        )
        .expect("alpha persistent put");
    let _ = core
        .plugin_cache_put(
            "alpha-cache",
            CacheScope::Temp,
            "ephemeral-key",
            Some("application/json"),
            b"{\"step\":1}",
            Some(epoch),
        )
        .expect("alpha temp put");
    let _ = core
        .plugin_cache_put(
            "beta-cache",
            CacheScope::Persistent,
            "shared-key",
            Some("text/plain"),
            b"beta-payload",
            Some(epoch),
        )
        .expect("beta persistent put");

    let alpha_entry = core
        .plugin_cache_get("alpha-cache", CacheScope::Persistent, "shared-key")
        .expect("alpha get")
        .expect("alpha entry");
    let beta_entry = core
        .plugin_cache_get("beta-cache", CacheScope::Persistent, "shared-key")
        .expect("beta get")
        .expect("beta entry");
    assert_eq!(alpha_entry.data, b"alpha-secret-payload");
    assert_eq!(beta_entry.data, b"beta-payload");
    assert!(
        core.plugin_cache_get("beta-cache", CacheScope::Temp, "ephemeral-key")
            .expect("beta temp get")
            .is_none(),
        "beta-cache must never see alpha-cache temp entries"
    );

    // 4. Stale vault_epoch guard and oversized external entry rejection.
    assert!(matches!(
        core.plugin_cache_put(
            "alpha-cache",
            CacheScope::Persistent,
            "stale",
            None,
            b"x",
            Some(epoch.saturating_add(99)),
        ),
        Err(CoreError::StaleVaultEpoch)
    ));
    let oversized = vec![b'z'; MAX_CACHE_ENTRY_BYTES_EXTERNAL + 1];
    assert!(matches!(
        core.plugin_cache_put(
            "alpha-cache",
            CacheScope::Persistent,
            "too-big",
            None,
            &oversized,
            Some(epoch),
        ),
        Err(CoreError::CacheEntryTooLarge { .. })
    ));

    // 5. Prefix listing, per-plugin stats, host stats, and scoped clearing.
    let listed = core
        .plugin_cache_list("alpha-cache", CacheScope::Persistent, Some("shared"))
        .expect("alpha prefix list");
    assert_eq!(listed.entries.len(), 1);
    assert_eq!(listed.entries[0].key, "shared-key");

    let alpha_stats = core.plugin_cache_stats("alpha-cache").expect("alpha stats");
    assert_eq!(alpha_stats.persistent_entries, 1);
    assert_eq!(alpha_stats.temp_entries, 1);

    let host_stats = core.get_cache_stats().expect("host stats");
    assert_eq!(host_stats.vault_persistent_entries, 3);
    assert_eq!(host_stats.vault_temp_entries, 1);
    assert_eq!(host_stats.plugin_partitions.len(), 2);

    let clear_alpha_temp = core
        .plugin_cache_clear("alpha-cache", CacheClearScope::Temp, Some(epoch))
        .expect("clear alpha temp");
    assert_eq!(clear_alpha_temp.removed_entries, 1);
    assert!(core
        .plugin_cache_get("alpha-cache", CacheScope::Persistent, "shared-key")
        .expect("alpha persistent survives temp clear")
        .is_some());

    // 5b. Symlinked plugin cache directory must fail closed on read, write, delete, and clear.
    #[cfg(unix)]
    {
        let beta_dir = cache_root
            .join("vaults")
            .join(&vault_id)
            .join("plugins")
            .join("beta-cache");
        let outside = workspace.join("outside-cache-target");
        fs::create_dir_all(&outside).expect("create outside dir");
        fs::remove_dir_all(&beta_dir).expect("remove real beta dir");
        std::os::unix::fs::symlink(&outside, &beta_dir).expect("symlink beta cache dir");
        assert!(core
            .plugin_cache_get("beta-cache", CacheScope::Persistent, "shared-key")
            .is_err());
        assert!(core
            .plugin_cache_put(
                "beta-cache",
                CacheScope::Persistent,
                "escaped",
                None,
                b"nope",
                Some(epoch),
            )
            .is_err());
        assert!(core
            .plugin_cache_clear("beta-cache", CacheClearScope::Persistent, Some(epoch))
            .is_err());
        fs::remove_file(&beta_dir).expect("remove beta symlink");
    }

    // 6. Removing vault from registry purges LOCAL_CACHE/vaults/<id> and LOCAL_TEMP/*/vaults/<id>.
    let _ = core
        .plugin_cache_put(
            "alpha-cache",
            CacheScope::Temp,
            "temp-before-remove",
            None,
            b"gone-soon",
            Some(epoch),
        )
        .expect("seed temp entry before vault removal");
    assert!(core.close_vault(), "close vault");
    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove vault from registry");
    assert!(
        !cache_root.join("vaults").join(&vault_id).exists(),
        "remove_vault_from_list must purge LOCAL_CACHE/vaults/<id>"
    );
    let temp_vault_dir = temp_root
        .join(core.cache_runtime().session_id())
        .join("vaults")
        .join(&vault_id);
    assert!(
        !temp_vault_dir.exists(),
        "remove_vault_from_list must purge LOCAL_TEMP/<session>/vaults/<id>"
    );

    drop(core);
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn wasm_abi_v2_enforces_cache_permissions_prefetch_and_isolated_cache_mutations() {
    let workspace = common::unique_temp_vault("cache-api-wasm");
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault");

    seed_external_cache_plugin(
        &vault_dir,
        "wasm-cache-rw",
        "7wAsMCa001",
        "wasm:execute cache:read cache:write",
        true,
    )
    .expect("seed wasm-cache-rw");
    seed_external_cache_plugin(
        &vault_dir,
        "wasm-cache-ro",
        "7wAsMCa002",
        "wasm:execute cache:read",
        true,
    )
    .expect("seed wasm-cache-ro");

    let engine = Arc::new(RecordingCacheWasmEngine::new(json!({
        "ok": true,
        "cacheMutations": [
            {
                "scope": "persistent",
                "key": "wasm:result",
                "contentType": "application/json",
                "dataBase64": encode_base64(b"{\"computed\":42}")
            },
            {
                "scope": "temp",
                "key": "wasm:scratch",
                "dataBase64": encode_base64(b"tmp-bytes")
            }
        ]
    })));
    let clock = Arc::new(SimulatedClock::new(
        stratomicon_core::NomUtcTimestamp::parse_strict("2026-12-31T12:00:00Z").expect("utc"),
    ));
    let mut core = CoreApi::with_clock_and_wasm_engine(
        RuntimeMode::LocalVault,
        clock,
        Arc::clone(&engine) as Arc<dyn WasmEngine>,
    );
    core.configure_local_data_dir(&workspace.join("app-data"))
        .expect("configure local data");
    let _ = core
        .configure_settings_path(&workspace.join("app-data").join("settings.json"))
        .expect("attach settings");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = core.set_global_wasm_enabled(true).expect("enable wasm");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = core
        .set_plugin_wasm_approval("wasm-cache-rw", true)
        .expect("approve wasm-cache-rw");
    let _ = core
        .set_plugin_wasm_approval("wasm-cache-ro", true)
        .expect("approve wasm-cache-ro");

    // 1. Guest returns cacheMutations -> committed to wasm-cache-rw's isolated namespace.
    let _ = core
        .invoke_plugin_command("wasm-cache-rw", "run", &json!({}))
        .expect("invoke wasm-cache-rw write");
    let saved = core
        .plugin_cache_get("wasm-cache-rw", CacheScope::Persistent, "wasm:result")
        .expect("read wasm persistent result")
        .expect("wasm:result persisted");
    assert_eq!(saved.data, b"{\"computed\":42}");
    assert_eq!(saved.content_type, "application/json");
    assert!(core
        .plugin_cache_get("wasm-cache-ro", CacheScope::Persistent, "wasm:result")
        .expect("ro plugin isolated")
        .is_none());

    // 2. Subsequent call with cacheKeys prefetches own cached entries into payload.cache.
    engine.set_next_response(json!({ "ok": true }));
    let _ = engine.take_payloads();
    let _ = core
        .invoke_plugin_command(
            "wasm-cache-rw",
            "run",
            &json!({
                "cacheScope": "persistent",
                "cacheKeys": ["wasm:result", "missing-key"]
            }),
        )
        .expect("invoke wasm-cache-rw prefetch");
    let payloads = engine.take_payloads();
    assert_eq!(payloads.len(), 1);
    assert_eq!(
        payloads[0]["cache"]["wasm:result"]["dataBase64"],
        json!(encode_base64(b"{\"computed\":42}"))
    );
    assert_eq!(payloads[0]["cache"]["missing-key"], JsonValue::Null);

    // 3. Read-only plugin attempting cacheMutations is denied with PermissionDenied(cache:write).
    engine.set_next_response(json!({
        "ok": true,
        "cacheMutations": [
            {
                "scope": "persistent",
                "key": "forbidden",
                "dataBase64": encode_base64(b"nope")
            }
        ]
    }));
    assert!(matches!(
        core.invoke_plugin_command("wasm-cache-ro", "run", &json!({})),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "cache:write"
        }))
    ));

    drop(core);
    let _ = fs::remove_dir_all(&workspace);
}
