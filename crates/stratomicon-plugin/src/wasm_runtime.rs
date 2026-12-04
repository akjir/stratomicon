// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Sandboxed WebAssembly runtime abstraction and versioned host-guest ABI (`v1`).
//!
//! All WASM execution is encapsulated behind [`WasmEngine`]. The default [`WasmiEngine`] uses the
//! pure-Rust `wasmi` interpreter (portable to Windows, Linux, and Android without JIT), with zero
//! host filesystem or network imports, fuel metering, and strict linear-memory bounds.

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

#[cfg(feature = "wasm-runtime")]
use wasmi::{
    Config, Engine, Instance, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder,
};

use crate::error::PluginError;
use crate::security::WasmSandboxLimits;
use crate::sync_contract::{SyncDecision, SyncHookContext};

/// Exported guest allocation function symbol.
pub const GUEST_ALLOC_EXPORT: &str = "stratomicon_alloc";

/// Exported guest deallocation function symbol.
pub const GUEST_DEALLOC_EXPORT: &str = "stratomicon_dealloc";

/// Exported guest command invocation symbol.
pub const GUEST_INVOKE_EXPORT: &str = "stratomicon_invoke";

/// Exported guest linear memory symbol.
pub const GUEST_MEMORY_EXPORT: &str = "memory";

/// Exported guest metadata symbol.
pub const GUEST_PLUGIN_INFO_EXPORT: &str = "stratomicon_plugin_info";

/// Exported guest sync hook symbol.
pub const GUEST_SYNC_HOOK_EXPORT: &str = "stratomicon_sync_hook";

/// Version number of the JSON-over-linear-memory host-guest ABI.
pub const WASM_ABI_VERSION: u32 = 1;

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

/// Pure-Rust interpreter-based [`WasmEngine`] powered by `wasmi`.
#[cfg(feature = "wasm-runtime")]
#[derive(Clone, Copy, Debug, Default)]
pub struct WasmiEngine;

#[cfg(feature = "wasm-runtime")]
impl WasmiEngine {
    /// Creates a new `wasmi`-backed sandbox engine instance.
    #[must_use]
    pub const fn new() -> Self {
        Self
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
        let request = WasmInvocationRequest {
            abi_version: WASM_ABI_VERSION,
            command: command.to_owned(),
            payload: payload.clone(),
        };
        let input_bytes =
            serde_json::to_vec(&request).map_err(|_| PluginError::WasmExecutionFailed {
                reason: "failed to encode request payload".into(),
            })?;
        let output_bytes =
            execute_guest_exchange(module_bytes, GUEST_INVOKE_EXPORT, &input_bytes, limits)?;
        let response: WasmInvocationResponse =
            serde_json::from_slice(&output_bytes).map_err(|_| {
                PluginError::WasmExecutionFailed {
                    reason: "guest returned malformed JSON response".into(),
                }
            })?;
        if !response.ok {
            return Err(PluginError::WasmExecutionFailed {
                reason: response
                    .error
                    .unwrap_or_else(|| "guest command returned failure".into()),
            });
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
        let output_bytes =
            execute_guest_exchange(module_bytes, GUEST_SYNC_HOOK_EXPORT, &input_bytes, limits)?;
        serde_json::from_slice(&output_bytes).map_err(|_| PluginError::WasmExecutionFailed {
            reason: "guest returned malformed SyncDecision JSON".into(),
        })
    }

    fn plugin_info(
        &self,
        module_bytes: &[u8],
        limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError> {
        let (mut store, instance, memory) = instantiate_sandboxed_module(module_bytes, limits)?;
        let info_func = instance
            .get_typed_func::<(), i64>(&store, GUEST_PLUGIN_INFO_EXPORT)
            .map_err(|_| PluginError::WasmExecutionFailed {
                reason: "missing stratomicon_plugin_info export".into(),
            })?;
        let packed = info_func
            .call(&mut store, ())
            .map_err(|error| map_wasmi_trap(&error))?;
        let raw_json = read_packed_guest_output(&mut store, instance, memory, packed, limits)?;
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

/// Per-store host state carrying `wasmi`'s [`StoreLimits`] resource caps.
#[cfg(feature = "wasm-runtime")]
struct SandboxStoreState {
    limits: StoreLimits,
}

/// Returns the default [`WasmEngine`] for the active feature configuration.
#[must_use]
pub fn default_wasm_engine() -> std::sync::Arc<dyn WasmEngine> {
    #[cfg(feature = "wasm-runtime")]
    {
        std::sync::Arc::new(WasmiEngine::new())
    }
    #[cfg(not(feature = "wasm-runtime"))]
    {
        std::sync::Arc::new(NoopWasmEngine)
    }
}

/// Allocates guest memory, writes `input_bytes`, invokes `export_name(ptr, len) -> i64`,
/// reads bounded output bytes, and releases temporary guest buffers.
#[cfg(feature = "wasm-runtime")]
fn execute_guest_exchange(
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

    let (mut store, instance, memory) = instantiate_sandboxed_module(module_bytes, limits)?;
    let alloc_func = instance
        .get_typed_func::<i32, i32>(&store, GUEST_ALLOC_EXPORT)
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "missing stratomicon_alloc export".into(),
        })?;
    let entry_func = instance
        .get_typed_func::<(i32, i32), i64>(&store, export_name)
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: format!("missing {export_name} export"),
        })?;

    let input_len_i32 =
        i32::try_from(input_bytes.len()).map_err(|_| PluginError::WasmPayloadTooLarge {
            length: input_bytes.len(),
            max_length: limits.max_input_bytes,
        })?;
    let input_ptr = alloc_func
        .call(&mut store, input_len_i32)
        .map_err(|error| map_wasmi_trap(&error))?;
    if input_ptr <= 0 {
        return Err(PluginError::WasmExecutionFailed {
            reason: "guest allocation failed".into(),
        });
    }

    let write_offset =
        usize::try_from(input_ptr).map_err(|_| PluginError::WasmExecutionFailed {
            reason: "invalid negative guest allocation pointer".into(),
        })?;
    memory
        .write(&mut store, write_offset, input_bytes)
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "guest linear memory write out of bounds".into(),
        })?;

    let packed_result = entry_func
        .call(&mut store, (input_ptr, input_len_i32))
        .map_err(|error| map_wasmi_trap(&error))?;
    try_dealloc_guest_buffer(&mut store, instance, input_ptr, input_len_i32);

    read_packed_guest_output(&mut store, instance, memory, packed_result, limits)
}

/// Compiles and instantiates `module_bytes` with fuel metering, memory caps, and zero host imports.
#[cfg(feature = "wasm-runtime")]
fn instantiate_sandboxed_module(
    module_bytes: &[u8],
    limits: &WasmSandboxLimits,
) -> Result<(Store<SandboxStoreState>, Instance, Memory), PluginError> {
    if module_bytes.len() > limits.max_module_bytes {
        return Err(PluginError::WasmModuleTooLarge {
            length: module_bytes.len(),
            max_length: limits.max_module_bytes,
        });
    }

    let mut configuration = Config::default();
    configuration.consume_fuel(true);
    let engine = Engine::new(&configuration);
    let module =
        Module::new(&engine, module_bytes).map_err(|_| PluginError::WasmExecutionFailed {
            reason: "module validation or compilation failed".into(),
        })?;

    let store_limits = StoreLimitsBuilder::new()
        .memory_size(limits.max_memory_bytes)
        .instances(1)
        .memories(1)
        .tables(2)
        .trap_on_grow_failure(true)
        .build();
    let mut store = Store::new(
        &engine,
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

    let linker = Linker::<SandboxStoreState>::new(&engine);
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

/// Converts a `wasmi` trap or instantiation error into a sanitized [`PluginError`].
#[cfg(feature = "wasm-runtime")]
fn map_wasmi_trap(error: &wasmi::Error) -> PluginError {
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

/// Reads and releases a packed `(ptr << 32) | len` output buffer from guest linear memory.
#[cfg(feature = "wasm-runtime")]
fn read_packed_guest_output(
    store: &mut Store<SandboxStoreState>,
    instance: Instance,
    memory: Memory,
    packed: i64,
    limits: &WasmSandboxLimits,
) -> Result<Vec<u8>, PluginError> {
    let bits = u64::from_ne_bytes(packed.to_ne_bytes());
    let output_ptr = usize::try_from(bits >> 32).unwrap_or(usize::MAX);
    let output_len = usize::try_from(bits & 0xFFFF_FFFF).unwrap_or(usize::MAX);

    if output_len > limits.max_output_bytes {
        return Err(PluginError::WasmPayloadTooLarge {
            length: output_len,
            max_length: limits.max_output_bytes,
        });
    }
    if output_ptr == 0 || output_len == 0 {
        return Err(PluginError::WasmExecutionFailed {
            reason: "guest returned empty output buffer".into(),
        });
    }

    let mut output_bytes = vec![0_u8; output_len];
    memory
        .read(&*store, output_ptr, &mut output_bytes)
        .map_err(|_| PluginError::WasmExecutionFailed {
            reason: "guest output buffer out of linear memory bounds".into(),
        })?;

    if let (Ok(ptr_i32), Ok(len_i32)) = (i32::try_from(output_ptr), i32::try_from(output_len)) {
        try_dealloc_guest_buffer(store, instance, ptr_i32, len_i32);
    }

    Ok(output_bytes)
}

/// Invokes optional `stratomicon_dealloc` export to release temporary guest allocations.
#[cfg(feature = "wasm-runtime")]
fn try_dealloc_guest_buffer(
    store: &mut Store<SandboxStoreState>,
    instance: Instance,
    pointer: i32,
    length: i32,
) {
    if let Ok(dealloc) = instance.get_typed_func::<(i32, i32), ()>(&*store, GUEST_DEALLOC_EXPORT) {
        let _ = dealloc.call(store, (pointer, length));
    }
}
