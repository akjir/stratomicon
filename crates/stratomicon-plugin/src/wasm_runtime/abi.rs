// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Host-Guest WebAssembly ABI `v2` constants, public wire types, [`WasmEngine`] trait, and
//! [`NoopWasmEngine`] fallback.

use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
#[cfg(feature = "wasm-runtime")]
use stratomicon_library::sanitize_single_line_label;
use stratomicon_library::{sha256_bytes, SHA256_DIGEST_BYTES};

use crate::error::PluginError;
use crate::security::WasmSandboxLimits;
use crate::sync_contract::{SyncDecision, SyncHookContext};

/// Default maximum compiled `wasmi` modules retained in `WasmiEngine`'s LRU cache on Android.
#[cfg(target_os = "android")]
pub const DEFAULT_MAX_CACHED_WASM_MODULES: usize = 8;

/// Default maximum compiled `wasmi` modules retained in `WasmiEngine`'s LRU cache on desktop.
#[cfg(not(target_os = "android"))]
pub const DEFAULT_MAX_CACHED_WASM_MODULES: usize = 32;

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

/// Exported guest allocation function symbol.
#[cfg(feature = "wasm-runtime")]
pub(crate) const GUEST_ALLOC_EXPORT: &str = "stratomicon_alloc";

/// Exported guest command invocation symbol.
#[cfg(feature = "wasm-runtime")]
pub(crate) const GUEST_INVOKE_EXPORT: &str = "stratomicon_invoke";

/// Exported guest linear memory symbol.
#[cfg(feature = "wasm-runtime")]
pub(crate) const GUEST_MEMORY_EXPORT: &str = "memory";

/// Exported guest metadata symbol.
#[cfg(feature = "wasm-runtime")]
pub(crate) const GUEST_PLUGIN_INFO_EXPORT: &str = "stratomicon_plugin_info";

/// Exported guest sync hook symbol.
#[cfg(feature = "wasm-runtime")]
pub(crate) const GUEST_SYNC_HOOK_EXPORT: &str = "stratomicon_sync_hook";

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
    /// Verified regular non-symlink file strictly contained within a canonical root directory.
    ContainedFile {
        /// Canonical root directory that must contain `path` at open time.
        canonical_root: PathBuf,
        /// Target regular non-symlink file path under `canonical_root`.
        path: PathBuf,
    },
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
        Self::from_inline_digest(plugin_id, sha256_bytes(module_bytes))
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

    /// Builds a cache key from a precomputed SHA-256 digest without re-hashing inline bytes.
    #[must_use]
    pub(crate) fn from_inline_digest(
        plugin_id: Option<&str>,
        sha256: [u8; SHA256_DIGEST_BYTES],
    ) -> Self {
        Self::InlineDigest {
            plugin_id: plugin_id.map(str::to_owned),
            sha256,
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

/// Borrowed request envelope serialized directly into guest memory without cloning payloads.
#[cfg(feature = "wasm-runtime")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BorrowedWasmInvocationRequest<'a> {
    pub(crate) abi_version: u32,
    pub(crate) command: &'a str,
    pub(crate) payload: &'a JsonValue,
}

/// Strips forbidden control/`BiDi` characters and clamps guest-supplied error text to [`MAX_GUEST_ERROR_BYTES`].
#[cfg(feature = "wasm-runtime")]
pub(crate) fn sanitize_guest_error(raw: &str) -> String {
    let sanitized = sanitize_single_line_label(raw, MAX_GUEST_ERROR_BYTES);
    if sanitized.is_empty() {
        "guest command returned failure".into()
    } else {
        sanitized
    }
}

#[cfg(all(test, feature = "wasm-runtime"))]
mod tests {
    use serde_json::json;

    use super::*;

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
}
