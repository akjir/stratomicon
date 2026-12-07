// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Sandboxed WebAssembly runtime abstraction and Host-Guest ABI `v2`.
//!
//! All WASM execution is encapsulated behind [`WasmEngine`]. The default [`WasmiEngine`] uses the
//! pure-Rust `wasmi` interpreter (portable to Windows, Linux, and Android without JIT), a bounded
//! metadata-keyed LRU compiled-module cache, fuel metering, strict linear-memory bounds, and
//! invocation-scoped read-only file slicing via `stratomicon_host::{file_size, read_file_slice}`.

#[cfg(feature = "wasm-runtime")]
use std::collections::BTreeMap;
#[cfg(feature = "wasm-runtime")]
use std::fs::{self, File};
#[cfg(feature = "wasm-runtime")]
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::Arc;
#[cfg(feature = "wasm-runtime")]
use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
#[cfg(feature = "wasm-runtime")]
use stratomicon_library::is_forbidden_control_or_bidi;
use stratomicon_library::{sha256_bytes, SHA256_DIGEST_BYTES};
#[cfg(feature = "wasm-runtime")]
use wasmi::errors::ErrorKind;
#[cfg(feature = "wasm-runtime")]
use wasmi::{
    Caller, Config, Engine, Extern, Instance, Linker, Memory, Module, Store, StoreLimits,
    StoreLimitsBuilder, TrapCode,
};

use crate::error::PluginError;
use crate::security::WasmSandboxLimits;
use crate::sync_contract::{SyncDecision, SyncHookContext};

/// Default maximum compiled `wasmi` modules retained in [`WasmiEngine`]'s LRU cache on Android.
#[cfg(target_os = "android")]
pub const DEFAULT_MAX_CACHED_WASM_MODULES: usize = 8;

/// Default maximum compiled `wasmi` modules retained in [`WasmiEngine`]'s LRU cache on desktop.
#[cfg(not(target_os = "android"))]
pub const DEFAULT_MAX_CACHED_WASM_MODULES: usize = 32;

/// Exported guest allocation function symbol.
#[cfg(feature = "wasm-runtime")]
pub const GUEST_ALLOC_EXPORT: &str = "stratomicon_alloc";

/// Exported guest command invocation symbol.
#[cfg(feature = "wasm-runtime")]
pub const GUEST_INVOKE_EXPORT: &str = "stratomicon_invoke";

/// Exported guest linear memory symbol.
#[cfg(feature = "wasm-runtime")]
pub const GUEST_MEMORY_EXPORT: &str = "memory";

/// Exported guest metadata symbol.
#[cfg(feature = "wasm-runtime")]
pub const GUEST_PLUGIN_INFO_EXPORT: &str = "stratomicon_plugin_info";

/// Exported guest sync hook symbol.
#[cfg(feature = "wasm-runtime")]
pub const GUEST_SYNC_HOOK_EXPORT: &str = "stratomicon_sync_hook";

/// Host import symbol returning the byte length of the attached read-only file (`-1` when absent).
pub const HOST_FILE_SIZE_IMPORT: &str = "file_size";

/// Exclusive WebAssembly import module namespace permitted by the ABI `v2` sandbox.
pub const HOST_IMPORT_MODULE: &str = "stratomicon_host";

/// Host import symbol copying a bounded slice of the attached read-only file into guest memory.
pub const HOST_READ_FILE_SLICE_IMPORT: &str = "read_file_slice";

/// Maximum byte count copied in a single `stratomicon_host::read_file_slice` call (`64 KiB`).
pub const MAX_WASM_FILE_SLICE_BYTES: usize = 65_536;

/// Version number of the host-guest ABI (`v2`: JSON envelope + `stratomicon_host` file slicing).
pub const WASM_ABI_VERSION: u32 = 2;

/// Host error code returned by `read_file_slice` when arguments or linear-memory bounds are invalid.
#[cfg(feature = "wasm-runtime")]
const HOST_ERR_INVALID_ARGS: i32 = -2;

/// Host error code returned by `read_file_slice` on I/O failure or read-budget exhaustion.
#[cfg(feature = "wasm-runtime")]
const HOST_ERR_IO_OR_LIMIT: i32 = -3;

/// Host error code returned by `read_file_slice` when no file is bound to the invocation.
#[cfg(feature = "wasm-runtime")]
const HOST_ERR_NO_FILE: i32 = -1;

/// Maximum UTF-8 byte length retained from a guest-reported WASM error string.
#[cfg(feature = "wasm-runtime")]
const MAX_GUEST_ERROR_BYTES: usize = 512;

/// Lazy `.wasm` byte loader invoked only on compiled-module cache misses.
pub type WasmModuleLoader<'a> = &'a mut dyn FnMut() -> Result<Vec<u8>, PluginError>;

/// Fallback engine used when the `wasm-runtime` Cargo feature is disabled.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopWasmEngine;

impl WasmEngine for NoopWasmEngine {
    fn invoke_command(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        _command: &str,
        _payload: &JsonValue,
        _file_input: &WasmFileInput,
        _limits: &WasmSandboxLimits,
    ) -> Result<JsonValue, PluginError> {
        Err(PluginError::WasmRuntimeUnavailable)
    }

    fn invoke_sync_hook(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        _context: &SyncHookContext,
        _limits: &WasmSandboxLimits,
    ) -> Result<SyncDecision, PluginError> {
        Err(PluginError::WasmRuntimeUnavailable)
    }

    fn plugin_info(
        &self,
        _cache_key: &WasmModuleCacheKey,
        _load_module_bytes: WasmModuleLoader<'_>,
        _limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError> {
        Err(PluginError::WasmRuntimeUnavailable)
    }
}

/// Transport-agnostic execution engine trait encapsulating sandboxed WebAssembly ABI `v2` calls.
pub trait WasmEngine: Send + Sync {
    /// Returns the number of compiled modules currently held in the engine cache.
    fn cached_module_count(&self) -> usize {
        0
    }

    /// Drops all compiled modules from the engine's in-memory cache.
    fn clear_cache(&self) {}

    /// Evicts all cached compiled modules owned by `plugin_id`.
    fn evict_plugin(&self, _plugin_id: &str) {}

    /// Invokes a declared plugin command inside a fresh isolated WASM ABI `v2` instance.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when validation, sandbox caps, execution, or decoding fail.
    fn invoke_command(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        command: &str,
        payload: &JsonValue,
        file_input: &WasmFileInput,
        limits: &WasmSandboxLimits,
    ) -> Result<JsonValue, PluginError>;

    /// Invokes a plugin's `stratomicon_sync_hook` export with [`SyncHookContext`].
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when validation, sandbox caps, execution, or decoding fail.
    fn invoke_sync_hook(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        context: &SyncHookContext,
        limits: &WasmSandboxLimits,
    ) -> Result<SyncDecision, PluginError>;

    /// Calls `stratomicon_plugin_info` inside a sandboxed instance and verifies ABI `v2` compatibility.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when module validation, fuel, memory, or ABI checks fail.
    fn plugin_info(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError>;
}

/// Invocation-scoped read-only file source exposed to ABI `v2` guests via `stratomicon_host`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum WasmFileInput {
    /// In-memory immutable byte slice (useful for tests and pre-loaded inputs).
    Bytes(Arc<[u8]>),
    /// Verified regular non-symlink file on disk opened read-only per invocation.
    File(PathBuf),
    /// No file is bound to this invocation (`file_size()` returns `-1`).
    #[default]
    None,
}

/// Versioned request envelope serialized into guest linear memory for `stratomicon_invoke`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmInvocationRequest {
    /// Host-guest ABI version number (`2`).
    pub abi_version: u32,
    /// Declared command identifier to run inside the plugin.
    pub command: String,
    /// Structured JSON command input payload.
    pub payload: JsonValue,
}

/// Versioned response envelope returned from guest `stratomicon_invoke`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmInvocationResponse {
    /// Structured JSON result when `ok` is true.
    pub data: Option<JsonValue>,
    /// Sanitized error text when `ok` is false.
    pub error: Option<String>,
    /// True when the guest command succeeded.
    pub ok: bool,
}

/// Stable cache key identifying a compiled WASM module without re-reading bytes on cache hit.
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum WasmModuleCacheKey {
    /// Synthetic in-memory module keyed by raw `.wasm` SHA-256 digest.
    InlineDigest {
        /// Optional owning plugin identifier for targeted eviction.
        plugin_id: Option<String>,
        /// SHA-256 digest of the inline `.wasm` bytes.
        sha256: [u8; SHA256_DIGEST_BYTES],
    },
    /// Directory or `.nomp` package module keyed by canonical package SHA-256 and relative path.
    PackageAsset {
        /// Canonical `stratomicon-plugin-sha256-v1` hex digest of the owning package.
        package_sha256: String,
        /// Verified owning plugin identifier for targeted eviction.
        plugin_id: String,
        /// Normalized relative `.wasm` path inside the package.
        wasm_path: String,
    },
}

impl WasmModuleCacheKey {
    /// Builds a cache key for inline `.wasm` bytes by hashing them once.
    #[must_use]
    pub fn from_inline(plugin_id: Option<&str>, module_bytes: &[u8]) -> Self {
        Self::InlineDigest {
            plugin_id: plugin_id.map(str::to_owned),
            sha256: sha256_bytes(module_bytes),
        }
    }

    /// Builds a metadata-only cache key for a disk or `.nomp` plugin `.wasm` entry.
    #[must_use]
    pub fn from_package(plugin_id: &str, package_sha256: &str, wasm_path: &str) -> Self {
        Self::PackageAsset {
            package_sha256: package_sha256.to_owned(),
            plugin_id: plugin_id.to_owned(),
            wasm_path: wasm_path.to_owned(),
        }
    }

    /// Returns the owning plugin identifier when recorded on this key.
    #[must_use]
    pub fn plugin_id(&self) -> Option<&str> {
        match self {
            Self::InlineDigest { plugin_id, .. } => plugin_id.as_deref(),
            Self::PackageAsset { plugin_id, .. } => Some(plugin_id.as_str()),
        }
    }
}

/// Self-reported guest metadata returned by `stratomicon_plugin_info`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmPluginInfo {
    /// Guest ABI version supported by the module (`2`).
    pub abi_version: u32,
    /// Declared command names implemented by the guest.
    pub commands: Vec<String>,
    /// Declared sync hook names implemented by the guest.
    pub hooks: Vec<String>,
    /// Guest-reported plugin identifier.
    pub plugin_id: String,
    /// Guest-reported semantic version string.
    pub version: String,
}

/// Pure-Rust interpreter-based [`WasmEngine`] powered by `wasmi` with a bounded LRU module cache.
#[cfg(feature = "wasm-runtime")]
#[derive(Debug)]
pub struct WasmiEngine {
    engine: Engine,
    module_cache: Mutex<LruModuleCache>,
}

#[cfg(feature = "wasm-runtime")]
impl WasmiEngine {
    /// Creates a new `wasmi`-backed sandbox engine with the platform-default LRU cache capacity.
    #[must_use]
    pub fn new() -> Self {
        Self::with_cache_capacity(DEFAULT_MAX_CACHED_WASM_MODULES)
    }

    /// Creates a new `wasmi`-backed sandbox engine retaining at most `max_cached_modules` entries.
    #[must_use]
    pub fn with_cache_capacity(max_cached_modules: usize) -> Self {
        let mut configuration = Config::default();
        configuration.consume_fuel(true);
        Self {
            engine: Engine::new(&configuration),
            module_cache: Mutex::new(LruModuleCache::new(max_cached_modules)),
        }
    }

    /// Returns a cached compiled [`Module`] on hit without calling `load_module_bytes`, or loads,
    /// validates, compiles, and inserts into the LRU cache on miss.
    fn compile_or_get_module(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        max_module_bytes: usize,
    ) -> Result<Module, PluginError> {
        {
            let mut cache = self
                .module_cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(module) = cache.get(cache_key) {
                return Ok(module);
            }
        }

        let module_bytes = load_module_bytes()?;
        if module_bytes.len() > max_module_bytes {
            return Err(PluginError::WasmModuleTooLarge {
                length: module_bytes.len(),
                max_length: max_module_bytes,
            });
        }

        let compiled = Module::new(&self.engine, &module_bytes).map_err(|_| {
            PluginError::WasmExecutionFailed {
                reason: "module validation or compilation failed".into(),
            }
        })?;

        let mut cache = self
            .module_cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        cache.insert(cache_key.clone(), compiled.clone());
        Ok(compiled)
    }

    /// Allocates guest memory, writes `input_bytes`, invokes `export_name(ptr, len) -> i64`,
    /// and reads bounded output bytes before dropping the isolated store.
    fn execute_guest_exchange(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        export_name: &str,
        input_bytes: &[u8],
        file_input: &WasmFileInput,
        limits: &WasmSandboxLimits,
    ) -> Result<Vec<u8>, PluginError> {
        if input_bytes.len() > limits.max_input_bytes {
            return Err(PluginError::WasmPayloadTooLarge {
                length: input_bytes.len(),
                max_length: limits.max_input_bytes,
            });
        }

        let (mut store, instance, memory) =
            self.instantiate_sandboxed_module(cache_key, load_module_bytes, file_input, limits)?;
        let alloc_function = instance
            .get_typed_func::<i32, i32>(&store, GUEST_ALLOC_EXPORT)
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: "missing stratomicon_alloc export".into(),
            })?;
        let entry_function = instance
            .get_typed_func::<(i32, i32), i64>(&store, export_name)
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: format!("missing {export_name} export"),
            })?;

        let input_length_i32 =
            i32::try_from(input_bytes.len()).map_err(|_| PluginError::WasmPayloadTooLarge {
                length: input_bytes.len(),
                max_length: limits.max_input_bytes,
            })?;
        let input_pointer = alloc_function
            .call(&mut store, input_length_i32)
            .map_err(|error| map_wasmi_trap(&error))?;
        if input_pointer <= 0 {
            return Err(PluginError::WasmExecutionFailed {
                reason: "guest allocation failed".into(),
            });
        }

        let write_offset =
            usize::try_from(input_pointer).map_err(|_| PluginError::WasmExecutionFailed {
                reason: "invalid negative guest allocation pointer".into(),
            })?;
        memory
            .write(&mut store, write_offset, input_bytes)
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: "guest linear memory write out of bounds".into(),
            })?;

        let packed_result = entry_function
            .call(&mut store, (input_pointer, input_length_i32))
            .map_err(|error| map_wasmi_trap(&error))?;

        read_packed_guest_output(&store, memory, packed_result, limits)
    }

    /// Instantiates a fresh isolated sandbox store with fuel metering, memory caps, and only
    /// the invocation-scoped `stratomicon_host` file-slicing imports.
    fn instantiate_sandboxed_module(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        file_input: &WasmFileInput,
        limits: &WasmSandboxLimits,
    ) -> Result<(Store<SandboxStoreState>, Instance, Memory), PluginError> {
        let module =
            self.compile_or_get_module(cache_key, load_module_bytes, limits.max_module_bytes)?;
        let scoped_file = OpenedScopedFile::open(file_input)?;
        let store_limits = StoreLimitsBuilder::new()
            .memory_size(limits.max_memory_bytes)
            .instances(1)
            .memories(1)
            .tables(2)
            .trap_on_grow_failure(true)
            .build();
        let mut store = Store::new(
            &self.engine,
            SandboxStoreState {
                file: scoped_file,
                limits: store_limits,
                max_file_read_bytes: limits.max_file_read_bytes,
                read_scratch: Vec::new(),
                total_bytes_read: 0,
            },
        );
        store.limiter(|state| &mut state.limits);
        store
            .set_fuel(limits.max_fuel)
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: "failed to initialize fuel limit".into(),
            })?;

        let linker = build_sandbox_linker(&self.engine)?;
        let instance = linker
            .instantiate_and_start(&mut store, &module)
            .map_err(|error| map_wasmi_trap(&error))?;
        let memory = instance
            .get_memory(&store, GUEST_MEMORY_EXPORT)
            .ok_or_else(|| PluginError::WasmExecutionFailed {
                reason: "guest module does not export linear memory".into(),
            })?;

        Ok((store, instance, memory))
    }
}

#[cfg(feature = "wasm-runtime")]
impl Default for WasmiEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(feature = "wasm-runtime")]
impl WasmEngine for WasmiEngine {
    fn cached_module_count(&self) -> usize {
        self.module_cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len()
    }

    fn clear_cache(&self) {
        self.module_cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
    }

    fn evict_plugin(&self, plugin_id: &str) {
        self.module_cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .evict_plugin(plugin_id);
    }

    fn invoke_command(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        command: &str,
        payload: &JsonValue,
        file_input: &WasmFileInput,
        limits: &WasmSandboxLimits,
    ) -> Result<JsonValue, PluginError> {
        let request = BorrowedWasmInvocationRequest {
            abi_version: WASM_ABI_VERSION,
            command,
            payload,
        };
        let input_bytes =
            serde_json::to_vec(&request).map_err(|_| PluginError::WasmExecutionFailed {
                reason: "failed to encode request payload".into(),
            })?;
        let output_bytes = self.execute_guest_exchange(
            cache_key,
            load_module_bytes,
            GUEST_INVOKE_EXPORT,
            &input_bytes,
            file_input,
            limits,
        )?;
        let response: WasmInvocationResponse =
            serde_json::from_slice(&output_bytes).map_err(|_| {
                PluginError::WasmExecutionFailed {
                    reason: "guest returned malformed JSON response".into(),
                }
            })?;
        if !response.ok {
            let reason = response.error.as_deref().map_or_else(
                || "guest command returned failure".into(),
                sanitize_guest_error,
            );
            return Err(PluginError::WasmExecutionFailed { reason });
        }
        Ok(response.data.unwrap_or(JsonValue::Null))
    }

    fn invoke_sync_hook(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        context: &SyncHookContext,
        limits: &WasmSandboxLimits,
    ) -> Result<SyncDecision, PluginError> {
        let input_bytes =
            serde_json::to_vec(context).map_err(|_| PluginError::WasmExecutionFailed {
                reason: "failed to encode sync hook context".into(),
            })?;
        let output_bytes = self.execute_guest_exchange(
            cache_key,
            load_module_bytes,
            GUEST_SYNC_HOOK_EXPORT,
            &input_bytes,
            &WasmFileInput::None,
            limits,
        )?;
        serde_json::from_slice(&output_bytes).map_err(|_| PluginError::WasmExecutionFailed {
            reason: "guest returned malformed SyncDecision JSON".into(),
        })
    }

    fn plugin_info(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError> {
        let (mut store, instance, memory) = self.instantiate_sandboxed_module(
            cache_key,
            load_module_bytes,
            &WasmFileInput::None,
            limits,
        )?;
        let info_function = instance
            .get_typed_func::<(), i64>(&store, GUEST_PLUGIN_INFO_EXPORT)
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: "missing stratomicon_plugin_info export".into(),
            })?;
        let packed = info_function
            .call(&mut store, ())
            .map_err(|error| map_wasmi_trap(&error))?;
        let raw_json = read_packed_guest_output(&store, memory, packed, limits)?;
        let info: WasmPluginInfo =
            serde_json::from_slice(&raw_json).map_err(|_| PluginError::WasmExecutionFailed {
                reason: "guest returned malformed plugin info JSON".into(),
            })?;
        if info.abi_version != WASM_ABI_VERSION {
            return Err(PluginError::WasmExecutionFailed {
                reason: format!("unsupported guest ABI version {}", info.abi_version),
            });
        }
        Ok(info)
    }
}

/// Borrowed request envelope serialized directly into guest memory without cloning payloads.
#[cfg(feature = "wasm-runtime")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BorrowedWasmInvocationRequest<'a> {
    abi_version: u32,
    command: &'a str,
    payload: &'a JsonValue,
}

/// Single compiled module entry paired with its monotonic LRU access tick.
#[cfg(feature = "wasm-runtime")]
#[derive(Debug)]
struct CachedWasmModule {
    last_used: u64,
    module: Module,
}

/// Bounded `std`-only LRU cache storing compiled `wasmi` modules keyed by package metadata or digest.
#[cfg(feature = "wasm-runtime")]
#[derive(Debug)]
struct LruModuleCache {
    access_counter: u64,
    entries: BTreeMap<WasmModuleCacheKey, CachedWasmModule>,
    max_entries: usize,
}

#[cfg(feature = "wasm-runtime")]
impl LruModuleCache {
    /// Creates an empty LRU cache bounded to `max_entries`.
    const fn new(max_entries: usize) -> Self {
        Self {
            access_counter: 0,
            entries: BTreeMap::new(),
            max_entries,
        }
    }

    /// Removes all cached entries.
    fn clear(&mut self) {
        self.entries.clear();
    }

    /// Evicts all entries whose cache key belongs to `plugin_id`.
    fn evict_plugin(&mut self, plugin_id: &str) {
        self.entries
            .retain(|key, _| key.plugin_id() != Some(plugin_id));
    }

    /// Looks up `key`, refreshes its recency tick on hit, and returns a cloned [`Module`] handle.
    fn get(&mut self, key: &WasmModuleCacheKey) -> Option<Module> {
        let tick = self.next_tick();
        let entry = self.entries.get_mut(key)?;
        entry.last_used = tick;
        Some(entry.module.clone())
    }

    /// Inserts `module` under `key`, evicting the single least-recently-used entry when at capacity.
    fn insert(&mut self, key: WasmModuleCacheKey, module: Module) {
        if self.max_entries == 0 {
            return;
        }
        if !self.entries.contains_key(&key) && self.entries.len() >= self.max_entries {
            if let Some(oldest_key) = self.find_least_recently_used_key() {
                self.entries.remove(&oldest_key);
            }
        }
        let tick = self.next_tick();
        self.entries.insert(
            key,
            CachedWasmModule {
                last_used: tick,
                module,
            },
        );
    }

    /// Returns the active number of cached compiled modules.
    fn len(&self) -> usize {
        self.entries.len()
    }

    /// Scans the small bounded map to identify the key with the lowest `last_used` tick.
    fn find_least_recently_used_key(&self) -> Option<WasmModuleCacheKey> {
        self.entries
            .iter()
            .min_by_key(|(_, cached)| cached.last_used)
            .map(|(key, _)| key.clone())
    }

    /// Advances and returns the monotonic recency counter.
    fn next_tick(&mut self) -> u64 {
        self.access_counter = self.access_counter.saturating_add(1);
        self.access_counter
    }
}

/// Active invocation-scoped read-only file handle held inside [`SandboxStoreState`].
#[cfg(feature = "wasm-runtime")]
enum OpenedScopedFile {
    Bytes(Arc<[u8]>),
    File { file: File, length: u64 },
    None,
}

#[cfg(feature = "wasm-runtime")]
impl OpenedScopedFile {
    /// Opens `input` safely without following symlinks on disk.
    fn open(input: &WasmFileInput) -> Result<Self, PluginError> {
        match input {
            WasmFileInput::None => Ok(Self::None),
            WasmFileInput::Bytes(bytes) => Ok(Self::Bytes(Arc::clone(bytes))),
            WasmFileInput::File(path) => {
                let link_metadata = fs::symlink_metadata(path)?;
                if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
                    return Err(PluginError::InvalidRelativePath);
                }
                let file = File::open(path)?;
                let open_metadata = file.metadata()?;
                if !open_metadata.is_file() {
                    return Err(PluginError::InvalidRelativePath);
                }
                Ok(Self::File {
                    file,
                    length: open_metadata.len(),
                })
            }
        }
    }

    /// Returns the total byte length as `Some(u64)`, or `None` when no file is bound.
    fn byte_length(&self) -> Option<u64> {
        match self {
            Self::None => None,
            Self::Bytes(bytes) => u64::try_from(bytes.len()).ok(),
            Self::File { length, .. } => Some(*length),
        }
    }
}

/// Per-store host state carrying `wasmi`'s [`StoreLimits`] and invocation-scoped file access.
#[cfg(feature = "wasm-runtime")]
struct SandboxStoreState {
    file: OpenedScopedFile,
    limits: StoreLimits,
    max_file_read_bytes: usize,
    read_scratch: Vec<u8>,
    total_bytes_read: usize,
}

#[cfg(feature = "wasm-runtime")]
impl SandboxStoreState {
    /// Returns the bound file size as `i64`, or `-1` when no file is attached.
    fn file_size_i64(&self) -> i64 {
        self.file
            .byte_length()
            .and_then(|length| i64::try_from(length).ok())
            .unwrap_or(-1)
    }
}

/// Returns the default [`WasmEngine`] for the active feature configuration.
#[must_use]
pub fn default_wasm_engine() -> Arc<dyn WasmEngine> {
    #[cfg(feature = "wasm-runtime")]
    {
        Arc::new(WasmiEngine::new())
    }
    #[cfg(not(feature = "wasm-runtime"))]
    {
        Arc::new(NoopWasmEngine)
    }
}

/// Constructs a `wasmi` [`Linker`] defining exclusively `stratomicon_host::{file_size, read_file_slice}`.
#[cfg(feature = "wasm-runtime")]
fn build_sandbox_linker(engine: &Engine) -> Result<Linker<SandboxStoreState>, PluginError> {
    let mut linker = Linker::<SandboxStoreState>::new(engine);
    linker
        .func_wrap(
            HOST_IMPORT_MODULE,
            HOST_FILE_SIZE_IMPORT,
            |caller: Caller<'_, SandboxStoreState>| -> i64 { caller.data().file_size_i64() },
        )
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "failed to bind stratomicon_host::file_size import".into(),
        })?;
    linker
        .func_wrap(
            HOST_IMPORT_MODULE,
            HOST_READ_FILE_SLICE_IMPORT,
            |mut caller: Caller<'_, SandboxStoreState>,
             offset: i64,
             dest_ptr: i32,
             length: i32|
             -> i32 {
                handle_host_read_file_slice(&mut caller, offset, dest_ptr, length)
            },
        )
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "failed to bind stratomicon_host::read_file_slice import".into(),
        })?;
    Ok(linker)
}

/// Implements `stratomicon_host::read_file_slice(offset, dest_ptr, length) -> i32` with strict caps.
#[cfg(feature = "wasm-runtime")]
fn handle_host_read_file_slice(
    caller: &mut Caller<'_, SandboxStoreState>,
    offset: i64,
    dest_ptr: i32,
    length: i32,
) -> i32 {
    let Some(file_length) = caller.data().file.byte_length() else {
        return HOST_ERR_NO_FILE;
    };
    let (Ok(offset_u64), Ok(dest_offset), Ok(requested_length)) = (
        u64::try_from(offset),
        usize::try_from(dest_ptr),
        usize::try_from(length),
    ) else {
        return HOST_ERR_INVALID_ARGS;
    };
    if dest_offset == 0 {
        return HOST_ERR_INVALID_ARGS;
    }
    if requested_length == 0 || offset_u64 >= file_length {
        return 0;
    }

    let remaining_u64 = file_length - offset_u64;
    let remaining_usize = usize::try_from(remaining_u64).unwrap_or(MAX_WASM_FILE_SLICE_BYTES);
    let to_read = requested_length
        .min(MAX_WASM_FILE_SLICE_BYTES)
        .min(remaining_usize);

    {
        let state = caller.data();
        if state.total_bytes_read.saturating_add(to_read) > state.max_file_read_bytes {
            return HOST_ERR_IO_OR_LIMIT;
        }
    }

    let Some(memory) = caller
        .get_export(GUEST_MEMORY_EXPORT)
        .and_then(Extern::into_memory)
    else {
        return HOST_ERR_INVALID_ARGS;
    };
    let Some(dest_end) = dest_offset.checked_add(to_read) else {
        return HOST_ERR_INVALID_ARGS;
    };
    if dest_end > memory.data_size(&*caller) {
        return HOST_ERR_INVALID_ARGS;
    }

    let bytes_clone = match &caller.data().file {
        OpenedScopedFile::Bytes(bytes) => Some(Arc::clone(bytes)),
        OpenedScopedFile::File { .. } | OpenedScopedFile::None => None,
    };
    if let Some(bytes) = bytes_clone {
        let Ok(start) = usize::try_from(offset_u64) else {
            return HOST_ERR_INVALID_ARGS;
        };
        let Some(slice) = bytes.get(start..start.saturating_add(to_read)) else {
            return HOST_ERR_INVALID_ARGS;
        };
        if memory.write(&mut *caller, dest_offset, slice).is_err() {
            return HOST_ERR_INVALID_ARGS;
        }
        caller.data_mut().total_bytes_read =
            caller.data().total_bytes_read.saturating_add(slice.len());
        return i32::try_from(slice.len()).unwrap_or(HOST_ERR_IO_OR_LIMIT);
    }

    read_disk_slice_into_guest(caller, memory, offset_u64, dest_offset, to_read)
}

/// Converts a `wasmi` trap or instantiation error into a sanitized [`PluginError`].
#[cfg(feature = "wasm-runtime")]
fn map_wasmi_trap(error: &wasmi::Error) -> PluginError {
    if error.as_trap_code() == Some(TrapCode::OutOfFuel) {
        return PluginError::WasmExecutionFailed {
            reason: "execution fuel budget exhausted".into(),
        };
    }
    if matches!(error.kind(), ErrorKind::Linker(_)) {
        return PluginError::WasmExecutionFailed {
            reason: "disallowed host import rejected by sandbox".into(),
        };
    }
    let raw = error.to_string();
    if raw.contains("fuel") || raw.contains("OutOfFuel") {
        return PluginError::WasmExecutionFailed {
            reason: "execution fuel budget exhausted".into(),
        };
    }
    if raw.contains("import") {
        return PluginError::WasmExecutionFailed {
            reason: "disallowed host import rejected by sandbox".into(),
        };
    }
    PluginError::WasmExecutionFailed {
        reason: "guest trapped during sandboxed execution".into(),
    }
}

/// Reads up to `to_read` bytes from an open disk file at `offset_u64` into guest linear memory
/// using a single reusable scratch buffer on [`SandboxStoreState`].
#[cfg(feature = "wasm-runtime")]
fn read_disk_slice_into_guest(
    caller: &mut Caller<'_, SandboxStoreState>,
    memory: Memory,
    offset_u64: u64,
    dest_offset: usize,
    to_read: usize,
) -> i32 {
    let mut scratch = std::mem::take(&mut caller.data_mut().read_scratch);
    if scratch.len() < to_read {
        scratch.resize(to_read, 0);
    }

    let read_result = match &mut caller.data_mut().file {
        OpenedScopedFile::File { file, .. } => {
            read_exact_or_eof(file, offset_u64, &mut scratch[..to_read])
        }
        OpenedScopedFile::Bytes(_) | OpenedScopedFile::None => Err(()),
    };

    let Ok(actual_read) = read_result else {
        caller.data_mut().read_scratch = scratch;
        return HOST_ERR_IO_OR_LIMIT;
    };

    let write_outcome = memory.write(&mut *caller, dest_offset, &scratch[..actual_read]);
    caller.data_mut().read_scratch = scratch;
    if write_outcome.is_err() {
        return HOST_ERR_INVALID_ARGS;
    }
    caller.data_mut().total_bytes_read = caller.data().total_bytes_read.saturating_add(actual_read);
    i32::try_from(actual_read).unwrap_or(HOST_ERR_IO_OR_LIMIT)
}

/// Seeks `file` to `offset` and reads until `destination` is filled or EOF is reached.
#[cfg(feature = "wasm-runtime")]
fn read_exact_or_eof(file: &mut File, offset: u64, destination: &mut [u8]) -> Result<usize, ()> {
    file.seek(SeekFrom::Start(offset)).map_err(|_| ())?;
    let mut filled: usize = 0;
    while filled < destination.len() {
        let count = file.read(&mut destination[filled..]).map_err(|_| ())?;
        if count == 0 {
            break;
        }
        filled += count;
    }
    Ok(filled)
}

/// Reads a packed `(ptr << 32) | len` output buffer from guest linear memory.
#[cfg(feature = "wasm-runtime")]
fn read_packed_guest_output(
    store: &Store<SandboxStoreState>,
    memory: Memory,
    packed: i64,
    limits: &WasmSandboxLimits,
) -> Result<Vec<u8>, PluginError> {
    let bits = u64::from_ne_bytes(packed.to_ne_bytes());
    let output_pointer = usize::try_from(bits >> 32).unwrap_or(usize::MAX);
    let output_length = usize::try_from(bits & 0xFFFF_FFFF).unwrap_or(usize::MAX);

    if output_length > limits.max_output_bytes {
        return Err(PluginError::WasmPayloadTooLarge {
            length: output_length,
            max_length: limits.max_output_bytes,
        });
    }
    if output_pointer == 0 || output_length == 0 {
        return Err(PluginError::WasmExecutionFailed {
            reason: "guest returned empty output buffer".into(),
        });
    }

    let mut output_bytes = vec![0_u8; output_length];
    memory
        .read(store, output_pointer, &mut output_bytes)
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "guest output buffer out of linear memory bounds".into(),
        })?;

    Ok(output_bytes)
}

/// Strips forbidden control/`BiDi` characters and clamps guest-supplied error text to [`MAX_GUEST_ERROR_BYTES`].
#[cfg(feature = "wasm-runtime")]
fn sanitize_guest_error(raw: &str) -> String {
    let mut sanitized = String::with_capacity(raw.len().min(MAX_GUEST_ERROR_BYTES));
    for character in raw.chars() {
        let mapped = if matches!(character, '\n' | '\r' | '\t') {
            ' '
        } else if is_forbidden_control_or_bidi(character) {
            continue;
        } else {
            character
        };
        if sanitized.len().saturating_add(mapped.len_utf8()) > MAX_GUEST_ERROR_BYTES {
            break;
        }
        sanitized.push(mapped);
    }
    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        "guest command returned failure".into()
    } else {
        trimmed.to_owned()
    }
}

#[cfg(all(test, feature = "wasm-runtime"))]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::json;

    use super::*;

    fn minimal_valid_wasm(label: &str) -> Vec<u8> {
        let mut custom_wasm = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];
        let section_length = u8::try_from(1 + label.len()).unwrap_or(0);
        custom_wasm.push(0x00);
        custom_wasm.push(section_length);
        custom_wasm.push(u8::try_from(label.len()).unwrap_or(0));
        custom_wasm.extend_from_slice(label.as_bytes());
        custom_wasm
    }

    #[test]
    fn sanitize_guest_error_strips_controls_bidi_and_clamps_length() {
        let dirty = "bad\x1b[31m\nerror\r\t\u{202E}\u{009B}\0detail";
        let clean = sanitize_guest_error(dirty);
        assert_eq!(clean, "bad[31m error  detail");

        let only_forbidden = "\0\x1b\u{202E}\u{009B}\r\n";
        assert_eq!(
            sanitize_guest_error(only_forbidden),
            "guest command returned failure"
        );

        let multibyte_oversized = "é".repeat(MAX_GUEST_ERROR_BYTES);
        let clamped = sanitize_guest_error(&multibyte_oversized);
        assert!(clamped.len() <= MAX_GUEST_ERROR_BYTES);
        assert_eq!(clamped.len(), MAX_GUEST_ERROR_BYTES);
    }

    #[test]
    fn borrowed_request_matches_owned_request_json_wire_format() {
        let payload = json!({ "relativePath": "docs/spec.pdf", "nested": { "flag": true } });
        let borrowed = BorrowedWasmInvocationRequest {
            abi_version: WASM_ABI_VERSION,
            command: "inspect_pdf",
            payload: &payload,
        };
        let owned = WasmInvocationRequest {
            abi_version: WASM_ABI_VERSION,
            command: "inspect_pdf".to_owned(),
            payload: payload.clone(),
        };
        assert_eq!(
            serde_json::to_vec(&borrowed).expect("borrowed serializes"),
            serde_json::to_vec(&owned).expect("owned serializes")
        );
    }

    #[test]
    fn wasmi_engine_skips_loader_on_cache_hit_and_evicts_lru_and_by_plugin() {
        let wasm_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
            .join("pdf")
            .join("pdf_inspector.wasm");
        let wasm_bytes = fs::read(&wasm_path).expect("read bundled pdf_inspector.wasm");
        let engine = WasmiEngine::with_cache_capacity(2);
        let limits = WasmSandboxLimits::default();
        let pdf_key = WasmModuleCacheKey::from_package("pdf", "digest-pdf", "pdf_inspector.wasm");
        let load_calls = AtomicUsize::new(0);

        let first = engine
            .plugin_info(
                &pdf_key,
                &mut || {
                    load_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(wasm_bytes.clone())
                },
                &limits,
            )
            .expect("first call compiles and caches");
        let second = engine
            .plugin_info(
                &pdf_key,
                &mut || {
                    load_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(wasm_bytes.clone())
                },
                &limits,
            )
            .expect("second call must hit cache without calling loader");
        assert_eq!(first, second);
        assert_eq!(first.abi_version, WASM_ABI_VERSION);
        assert_eq!(
            load_calls.load(Ordering::SeqCst),
            1,
            "cache hit must not re-read module bytes"
        );
        assert_eq!(engine.cached_module_count(), 1);

        // Insert a second module, touch pdf_key so it stays hot, then insert a third to evict `m1`.
        let key_one = WasmModuleCacheKey::from_package("plug-a", "digest-a", "a.wasm");
        let key_two = WasmModuleCacheKey::from_package("plug-b", "digest-b", "b.wasm");
        let bytes_one = minimal_valid_wasm("m001");
        let bytes_two = minimal_valid_wasm("m002");

        engine
            .compile_or_get_module(
                &key_one,
                &mut || Ok(bytes_one.clone()),
                limits.max_module_bytes,
            )
            .expect("compile plug-a");
        assert_eq!(engine.cached_module_count(), 2);

        // Refresh `pdf` recency so `plug-a` becomes least recently used.
        engine
            .plugin_info(
                &pdf_key,
                &mut || Err(PluginError::WasmArtifactMissing),
                &limits,
            )
            .expect("pdf must still be cached");
        engine
            .compile_or_get_module(
                &key_two,
                &mut || Ok(bytes_two.clone()),
                limits.max_module_bytes,
            )
            .expect("compile plug-b evicts plug-a");
        assert_eq!(engine.cached_module_count(), 2);

        // `pdf` must remain cached while `plug-a` was evicted.
        engine
            .plugin_info(
                &pdf_key,
                &mut || Err(PluginError::WasmArtifactMissing),
                &limits,
            )
            .expect("pdf must survive LRU eviction of plug-a");
        assert!(engine
            .compile_or_get_module(
                &key_one,
                &mut || Err(PluginError::WasmArtifactMissing),
                limits.max_module_bytes,
            )
            .is_err());

        // Targeted plugin eviction removes only `pdf`, leaving `plug-b`.
        engine.evict_plugin("pdf");
        assert_eq!(engine.cached_module_count(), 1);
        engine.clear_cache();
        assert_eq!(engine.cached_module_count(), 0);
    }

    #[test]
    fn wasmi_engine_streams_disk_and_memory_files_through_abi_v2_host_imports() {
        let wasm_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
            .join("pdf")
            .join("pdf_inspector.wasm");
        let wasm_bytes = fs::read(&wasm_path).expect("read bundled pdf_inspector.wasm");
        let engine = WasmiEngine::new();
        let limits = WasmSandboxLimits::default();
        let key = WasmModuleCacheKey::from_inline(Some("pdf"), &wasm_bytes);

        let sample_pdf = concat!(
            "%PDF-1.7\n",
            "1 0 obj << /Type /Page >> endobj\n",
            "2 0 obj << /Type /Page >> endobj\n",
            "trailer << >>\n%%EOF\n"
        );
        let mem_result = engine
            .invoke_command(
                &key,
                &mut || Ok(wasm_bytes.clone()),
                "inspect_pdf",
                &json!({}),
                &WasmFileInput::Bytes(Arc::from(sample_pdf.as_bytes())),
                &limits,
            )
            .expect("in-memory ABI v2 file slice inspection must succeed");
        assert_eq!(mem_result["isValidPdf"], json!(true));
        assert_eq!(mem_result["pdfVersion"], json!("1.7"));
        assert_eq!(mem_result["estimatedPageCount"], json!(2));

        let temp_pdf = std::env::temp_dir().join(format!(
            "stratomicon-abi-v2-test-{}.pdf",
            std::process::id()
        ));
        fs::write(&temp_pdf, sample_pdf.as_bytes()).expect("write temp pdf");
        let disk_result = engine
            .invoke_command(
                &key,
                &mut || Err(PluginError::WasmArtifactMissing),
                "inspect_pdf",
                &json!({}),
                &WasmFileInput::File(temp_pdf.clone()),
                &limits,
            )
            .expect("disk-backed ABI v2 file slice inspection must succeed from cached module");
        let _ = fs::remove_file(&temp_pdf);
        assert_eq!(disk_result, mem_result);

        // Tight read budget rejects reading beyond `max_file_read_bytes`.
        let tight_limits = WasmSandboxLimits {
            max_file_read_bytes: 8,
            ..limits
        };
        let budget_error = engine
            .invoke_command(
                &key,
                &mut || Err(PluginError::WasmArtifactMissing),
                "inspect_pdf",
                &json!({}),
                &WasmFileInput::Bytes(Arc::from(sample_pdf.as_bytes())),
                &tight_limits,
            )
            .expect_err("read budget smaller than file must fail");
        assert!(matches!(
            budget_error,
            PluginError::WasmExecutionFailed { .. }
        ));
    }
}
