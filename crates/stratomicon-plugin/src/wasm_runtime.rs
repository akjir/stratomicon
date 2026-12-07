// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Sandboxed WebAssembly runtime abstraction and versioned host-guest ABI (`v1`).
//!
//! All WASM execution is encapsulated behind [`WasmEngine`]. The default [`WasmiEngine`] uses the
//! pure-Rust `wasmi` interpreter (portable to Windows, Linux, and Android without JIT), with zero
//! host filesystem or network imports, compiled module caching, fuel metering, and strict
//! linear-memory bounds.

#[cfg(feature = "wasm-runtime")]
use std::collections::BTreeMap;
use std::sync::Arc;
#[cfg(feature = "wasm-runtime")]
use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
#[cfg(feature = "wasm-runtime")]
use stratomicon_library::{is_forbidden_control_or_bidi, sha256_bytes, SHA256_DIGEST_BYTES};
#[cfg(feature = "wasm-runtime")]
use wasmi::errors::ErrorKind;
#[cfg(feature = "wasm-runtime")]
use wasmi::{
    Config, Engine, Instance, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder,
    TrapCode,
};

use crate::error::PluginError;
use crate::security::WasmSandboxLimits;
use crate::sync_contract::{SyncDecision, SyncHookContext};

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

/// Version number of the JSON-over-linear-memory host-guest ABI.
pub const WASM_ABI_VERSION: u32 = 1;

/// Maximum number of compiled `wasmi` modules retained in [`WasmiEngine`]'s in-memory cache.
#[cfg(feature = "wasm-runtime")]
const MAX_CACHED_WASM_MODULES: usize = 64;

/// Maximum UTF-8 byte length retained from a guest-reported WASM error string.
#[cfg(feature = "wasm-runtime")]
const MAX_GUEST_ERROR_BYTES: usize = 512;

/// Fallback engine used when the `wasm-runtime` Cargo feature is disabled.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopWasmEngine;

impl WasmEngine for NoopWasmEngine {
    fn invoke_command(
        &self,
        _module_bytes: &[u8],
        _command: &str,
        _payload: &JsonValue,
        _limits: &WasmSandboxLimits,
    ) -> Result<JsonValue, PluginError> {
        Err(PluginError::WasmRuntimeUnavailable)
    }

    fn invoke_sync_hook(
        &self,
        _module_bytes: &[u8],
        _context: &SyncHookContext,
        _limits: &WasmSandboxLimits,
    ) -> Result<SyncDecision, PluginError> {
        Err(PluginError::WasmRuntimeUnavailable)
    }

    fn plugin_info(
        &self,
        _module_bytes: &[u8],
        _limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError> {
        Err(PluginError::WasmRuntimeUnavailable)
    }
}

/// Transport-agnostic execution engine trait encapsulating sandboxed WebAssembly plugin calls.
pub trait WasmEngine: Send + Sync {
    /// Invokes a declared plugin command inside a fresh isolated WASM instance.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when validation, sandbox caps, execution, or decoding fail.
    fn invoke_command(
        &self,
        module_bytes: &[u8],
        command: &str,
        payload: &JsonValue,
        limits: &WasmSandboxLimits,
    ) -> Result<JsonValue, PluginError>;

    /// Invokes a plugin's `stratomicon_sync_hook` export with [`SyncHookContext`].
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when validation, sandbox caps, execution, or decoding fail.
    fn invoke_sync_hook(
        &self,
        module_bytes: &[u8],
        context: &SyncHookContext,
        limits: &WasmSandboxLimits,
    ) -> Result<SyncDecision, PluginError>;

    /// Calls `stratomicon_plugin_info` inside a sandboxed instance and validates ABI compatibility.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when module validation, fuel, memory, or ABI checks fail.
    fn plugin_info(
        &self,
        module_bytes: &[u8],
        limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError>;
}

/// Versioned request envelope serialized into guest linear memory for `stratomicon_invoke`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmInvocationRequest {
    /// Host-guest ABI version number.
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

/// Self-reported guest metadata returned by `stratomicon_plugin_info`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmPluginInfo {
    /// Guest ABI version supported by the module.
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

/// Pure-Rust interpreter-based [`WasmEngine`] powered by `wasmi` with compiled module caching.
#[cfg(feature = "wasm-runtime")]
#[derive(Debug)]
pub struct WasmiEngine {
    engine: Engine,
    module_cache: Mutex<BTreeMap<[u8; SHA256_DIGEST_BYTES], Module>>,
}

#[cfg(feature = "wasm-runtime")]
impl WasmiEngine {
    /// Creates a new `wasmi`-backed sandbox engine instance with a bounded compiled-module cache.
    #[must_use]
    pub fn new() -> Self {
        let mut configuration = Config::default();
        configuration.consume_fuel(true);
        Self {
            engine: Engine::new(&configuration),
            module_cache: Mutex::new(BTreeMap::new()),
        }
    }

    /// Returns a cached compiled [`Module`] keyed by SHA-256 digest, compiling on cache miss.
    fn compile_or_get_module(&self, module_bytes: &[u8]) -> Result<Module, PluginError> {
        let digest = sha256_bytes(module_bytes);
        {
            let cache = self
                .module_cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(module) = cache.get(&digest) {
                return Ok(module.clone());
            }
        }

        let compiled = Module::new(&self.engine, module_bytes).map_err(|_| {
            PluginError::WasmExecutionFailed {
                reason: "module validation or compilation failed".into(),
            }
        })?;

        let mut cache = self
            .module_cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if cache.len() >= MAX_CACHED_WASM_MODULES && !cache.contains_key(&digest) {
            cache.clear();
        }
        cache.insert(digest, compiled.clone());
        Ok(compiled)
    }

    /// Allocates guest memory, writes `input_bytes`, invokes `export_name(ptr, len) -> i64`,
    /// and reads bounded output bytes before dropping the isolated store.
    fn execute_guest_exchange(
        &self,
        module_bytes: &[u8],
        export_name: &str,
        input_bytes: &[u8],
        limits: &WasmSandboxLimits,
    ) -> Result<Vec<u8>, PluginError> {
        if input_bytes.len() > limits.max_input_bytes {
            return Err(PluginError::WasmPayloadTooLarge {
                length: input_bytes.len(),
                max_length: limits.max_input_bytes,
            });
        }

        let (mut store, instance, memory) =
            self.instantiate_sandboxed_module(module_bytes, limits)?;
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

    /// Instantiates a fresh isolated sandbox store for `module_bytes` with fuel metering,
    /// memory caps, and zero host imports.
    fn instantiate_sandboxed_module(
        &self,
        module_bytes: &[u8],
        limits: &WasmSandboxLimits,
    ) -> Result<(Store<SandboxStoreState>, Instance, Memory), PluginError> {
        if module_bytes.len() > limits.max_module_bytes {
            return Err(PluginError::WasmModuleTooLarge {
                length: module_bytes.len(),
                max_length: limits.max_module_bytes,
            });
        }

        let module = self.compile_or_get_module(module_bytes)?;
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
                limits: store_limits,
            },
        );
        store.limiter(|state| &mut state.limits);
        store
            .set_fuel(limits.max_fuel)
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: "failed to initialize fuel limit".into(),
            })?;

        let linker = Linker::<SandboxStoreState>::new(&self.engine);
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
    fn invoke_command(
        &self,
        module_bytes: &[u8],
        command: &str,
        payload: &JsonValue,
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
        let output_bytes =
            self.execute_guest_exchange(module_bytes, GUEST_INVOKE_EXPORT, &input_bytes, limits)?;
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
        module_bytes: &[u8],
        context: &SyncHookContext,
        limits: &WasmSandboxLimits,
    ) -> Result<SyncDecision, PluginError> {
        let input_bytes =
            serde_json::to_vec(context).map_err(|_| PluginError::WasmExecutionFailed {
                reason: "failed to encode sync hook context".into(),
            })?;
        let output_bytes = self.execute_guest_exchange(
            module_bytes,
            GUEST_SYNC_HOOK_EXPORT,
            &input_bytes,
            limits,
        )?;
        serde_json::from_slice(&output_bytes).map_err(|_| PluginError::WasmExecutionFailed {
            reason: "guest returned malformed SyncDecision JSON".into(),
        })
    }

    fn plugin_info(
        &self,
        module_bytes: &[u8],
        limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError> {
        let (mut store, instance, memory) =
            self.instantiate_sandboxed_module(module_bytes, limits)?;
        let info_function = instance
            .get_typed_func::<(), i64>(&store, GUEST_PLUGIN_INFO_EXPORT)
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: "missing stratomicon_plugin_info export".into(),
            })?;
        let packed = info_function
            .call(&mut store, ())
            .map_err(|error| map_wasmi_trap(&error))?;
        let raw_json = read_packed_guest_output(&store, memory, packed, limits)?;
        let plugin_info: WasmPluginInfo =
            serde_json::from_slice(&raw_json).map_err(|_| PluginError::WasmExecutionFailed {
                reason: "guest returned malformed plugin info JSON".into(),
            })?;
        if plugin_info.abi_version != WASM_ABI_VERSION {
            return Err(PluginError::WasmExecutionFailed {
                reason: format!("unsupported guest ABI version {}", plugin_info.abi_version),
            });
        }
        Ok(plugin_info)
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

/// Per-store host state carrying `wasmi`'s [`StoreLimits`] resource caps.
#[cfg(feature = "wasm-runtime")]
struct SandboxStoreState {
    limits: StoreLimits,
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
        let payload = json!({ "bytes": [1, 2, 3], "nested": { "flag": true } });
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
    fn wasmi_engine_caches_compiled_modules_and_evicts_at_cap() {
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

        let first = engine
            .plugin_info(&wasm_bytes, &limits)
            .expect("first call compiles and caches");
        let second = engine
            .plugin_info(&wasm_bytes, &limits)
            .expect("second call reuses cached module");
        assert_eq!(first, second);
        {
            let cache = engine
                .module_cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            assert_eq!(cache.len(), 1);
        }

        // Fill cache to MAX_CACHED_WASM_MODULES with distinct minimal valid WASM modules.
        for index in 0..MAX_CACHED_WASM_MODULES {
            let mut custom_wasm = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];
            // Custom section (id = 0) with unique name payload so SHA-256 differs per module.
            let label = format!("m{index:04}");
            let section_length = u8::try_from(1 + label.len()).unwrap_or(0);
            custom_wasm.push(0x00);
            custom_wasm.push(section_length);
            custom_wasm.push(u8::try_from(label.len()).unwrap_or(0));
            custom_wasm.extend_from_slice(label.as_bytes());
            assert!(engine.compile_or_get_module(&custom_wasm).is_ok());
        }
        let cache_length = engine
            .module_cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len();
        assert!(
            cache_length <= MAX_CACHED_WASM_MODULES,
            "module cache must stay bounded at MAX_CACHED_WASM_MODULES, got {cache_length}"
        );
    }
}
