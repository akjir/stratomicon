// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure-Rust `wasmi` interpreter [`WasmEngine`] with per-module isolated engines, generation-tracked
//! LRU module caching, strict compile-time limits, deterministic fuel metering, and bounded linear
//! memory and table allocation.

use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex, PoisonError};

use serde_json::Value as JsonValue;
use wasmi::errors::ErrorKind;
use wasmi::{
    CompilationMode, Config, EnforcedLimits, Engine, Instance, Memory, Module, Store,
    StoreLimitsBuilder, TrapCode,
};

use crate::error::PluginError;
use crate::security::WasmSandboxLimits;
use crate::sync_contract::{SyncDecision, SyncHookContext};
use crate::wasm_runtime::abi::{
    self, BorrowedWasmInvocationRequest, WasmEngine, WasmFileInput, WasmInvocationResponse,
    WasmModuleCacheKey, WasmModuleLoader, WasmPluginInfo, DEFAULT_MAX_CACHED_WASM_MODULES,
    GUEST_ALLOC_EXPORT, GUEST_INVOKE_EXPORT, GUEST_MEMORY_EXPORT, GUEST_PLUGIN_INFO_EXPORT,
    GUEST_SYNC_HOOK_EXPORT, WASM_ABI_VERSION,
};
use crate::wasm_runtime::cache::{CompiledModuleEntry, LruModuleCache};
use crate::wasm_runtime::host_fs::{self, OpenedScopedFile, SandboxStoreState};

/// Maximum cached interpreter stacks retained per compiled module [`Engine`].
const MAX_CACHED_STACKS_PER_MODULE: usize = 1;

/// Hard upper bound on cumulative element items across all WASM element segments per module.
const MAX_WASM_ELEMENT_ITEMS: usize = MAX_WASM_TABLES * MAX_WASM_TABLE_ELEMENTS;

/// Hard upper bound on WASM element segments per module (matches [`EnforcedLimits::strict`]).
const MAX_WASM_ELEMENT_SEGMENTS: usize = 1_000;

/// Maximum number of runtime instances created inside one sandbox [`Store`].
const MAX_WASM_INSTANCES: usize = 1;

/// Maximum number of linear memories permitted per sandboxed WASM instance.
const MAX_WASM_MEMORIES: usize = 1;

/// Maximum number of tables permitted per sandboxed WASM instance.
const MAX_WASM_TABLES: usize = 2;

/// Hard upper bound on elements per WASM table inside one sandbox [`Store`].
const MAX_WASM_TABLE_ELEMENTS: usize = 16_384;

/// Standard WebAssembly version 1 binary magic and version header.
const WASM_BINARY_HEADER: [u8; 8] = [0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];

/// WebAssembly binary section identifier for the Element section.
const WASM_ELEMENT_SECTION_ID: u8 = 9;

/// Conservative per-element host memory accounting (bytes) for WASM table slots.
const WASM_TABLE_ELEMENT_ACCOUNTING_BYTES: usize = std::mem::size_of::<u64>();

/// Per-invocation resource usage metrics collected after a sandboxed WASM execution completes.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct WasmExecutionMetrics {
    /// True when the compiled module was served from the LRU cache without recompiling.
    pub cache_hit: bool,
    /// Total host file bytes read by the guest via `stratomicon_host::read_file_slice`.
    pub file_bytes_read: usize,
    /// Deterministic `wasmi` instruction fuel units consumed during instantiation and execution.
    pub fuel_consumed: u64,
    /// Byte length of the serialized request payload written into guest linear memory.
    pub input_bytes: usize,
    /// Byte length of the response slice borrowed from guest linear memory.
    pub output_bytes: usize,
    /// Guest linear memory byte size observed at invocation completion.
    pub peak_linear_memory_bytes: usize,
}

/// Pure-Rust interpreter-based [`WasmEngine`] powered by `wasmi` with a bounded LRU cache of
/// per-module isolated engines so eviction and cache clearing immediately reclaim `CodeMap` RAM,
/// plus per-key single-flight cold compilation coordination.
#[derive(Debug)]
pub struct WasmiEngine {
    in_flight: Mutex<BTreeMap<WasmModuleCacheKey, Arc<InFlightCompileSlot>>>,
    module_cache: Mutex<LruModuleCache>,
}

impl WasmiEngine {
    /// Creates a new `wasmi`-backed sandbox engine with the platform-default LRU cache capacity.
    #[must_use]
    pub fn new() -> Self {
        Self::with_cache_capacity(DEFAULT_MAX_CACHED_WASM_MODULES)
    }

    /// Creates a new `wasmi`-backed sandbox engine retaining at most `max_cached_modules` entries.
    #[must_use]
    pub fn with_cache_capacity(max_cached_modules: usize) -> Self {
        Self {
            in_flight: Mutex::new(BTreeMap::new()),
            module_cache: Mutex::new(LruModuleCache::new(max_cached_modules)),
        }
    }

    /// Invokes a guest command export and returns both the decoded JSON payload and per-invocation
    /// [`WasmExecutionMetrics`] (`cache_hit`, fuel consumed, peak linear memory, and I/O counters).
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] when module loading, compilation, limits, host I/O, or guest
    /// execution fail.
    pub fn invoke_command_with_metrics(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        command: &str,
        payload: &JsonValue,
        file_input: &WasmFileInput,
        limits: &WasmSandboxLimits,
    ) -> Result<(JsonValue, WasmExecutionMetrics), PluginError> {
        let request = BorrowedWasmInvocationRequest {
            abi_version: WASM_ABI_VERSION,
            command,
            payload,
        };
        let input_bytes =
            serde_json::to_vec(&request).map_err(|_| PluginError::WasmExecutionFailed {
                reason: "failed to encode request payload".into(),
            })?;
        let (response, metrics): (WasmInvocationResponse, WasmExecutionMetrics) = self
            .execute_guest_exchange(
                GuestExchangeRequest {
                    cache_key,
                    export_name: GUEST_INVOKE_EXPORT,
                    file_input,
                    input_bytes: &input_bytes,
                    limits,
                    load_module_bytes,
                },
                |output_slice| {
                    serde_json::from_slice(output_slice).map_err(|_| {
                        PluginError::WasmExecutionFailed {
                            reason: "guest returned malformed JSON response".into(),
                        }
                    })
                },
            )?;
        if !response.ok {
            let reason = response.error.as_deref().map_or_else(
                || "guest command returned failure".into(),
                abi::sanitize_guest_error,
            );
            return Err(PluginError::WasmExecutionFailed { reason });
        }
        Ok((response.data.unwrap_or(JsonValue::Null), metrics))
    }

    /// Test helper returning the compiled entry without cache-hit metadata.
    #[cfg(test)]
    fn compile_or_get_module(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        max_module_bytes: usize,
    ) -> Result<Arc<CompiledModuleEntry>, PluginError> {
        self.compile_or_get_module_with_hit(cache_key, load_module_bytes, max_module_bytes)
            .map(|(compiled, _)| compiled)
    }

    /// Returns `(compiled_entry, cache_hit)` using a fast-path cache lookup and per-key
    /// single-flight coordination (`Mutex` + `Condvar`) so concurrent cold misses compile each
    /// `.wasm` module exactly once without holding locks across loader callbacks or compilation.
    fn compile_or_get_module_with_hit(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        max_module_bytes: usize,
    ) -> Result<(Arc<CompiledModuleEntry>, bool), PluginError> {
        loop {
            {
                let mut cache = self
                    .module_cache
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                if let Some(hit_result) = cache.get_within_limit(cache_key, max_module_bytes) {
                    return hit_result.map(|compiled| (compiled, true));
                }
            }

            let (observed_generation, leader_slot) = {
                let mut pending = self
                    .in_flight
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                if let Some(existing_slot) = pending.get(cache_key) {
                    let wait_slot = Arc::clone(existing_slot);
                    drop(pending);
                    if let Some((compiled, raw_module_len)) = wait_slot.wait_for_outcome() {
                        if raw_module_len > max_module_bytes {
                            return Err(PluginError::WasmModuleTooLarge {
                                length: raw_module_len,
                                max_length: max_module_bytes,
                            });
                        }
                        return Ok((compiled, false));
                    }
                    continue;
                }

                // Lock order is strictly `in_flight -> module_cache` to remain deadlock-free.
                let generation = {
                    let mut cache = self
                        .module_cache
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner);
                    if let Some(hit_result) = cache.get_within_limit(cache_key, max_module_bytes) {
                        return hit_result.map(|compiled| (compiled, true));
                    }
                    cache.generation()
                };

                let slot = Arc::new(InFlightCompileSlot::new());
                pending.insert(cache_key.clone(), Arc::clone(&slot));
                (generation, slot)
            };

            let guard = InFlightCompileGuard::new(&self.in_flight, cache_key.clone(), leader_slot);
            let module_bytes = load_module_bytes()?;
            let raw_module_len = module_bytes.len();
            if raw_module_len > max_module_bytes {
                return Err(PluginError::WasmModuleTooLarge {
                    length: raw_module_len,
                    max_length: max_module_bytes,
                });
            }

            let total_element_items = scan_wasm_element_items(&module_bytes)?;
            let engine = build_sandbox_engine();
            let module =
                Module::new(&engine, &module_bytes).map_err(|_| invalid_wasm_module_error())?;
            let linker = host_fs::build_sandbox_linker(&engine)?;
            let compiled = Arc::new(CompiledModuleEntry {
                engine,
                linker,
                module,
                total_element_items,
            });

            let was_invalidated = {
                let mut cache = self
                    .module_cache
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                if cache.generation() == observed_generation {
                    cache.insert(cache_key.clone(), Arc::clone(&compiled), raw_module_len);
                    false
                } else {
                    true
                }
            };

            let published = if was_invalidated {
                None
            } else {
                Some((Arc::clone(&compiled), raw_module_len))
            };
            guard.complete(published);
            return Ok((compiled, false));
        }
    }

    /// Allocates guest memory, writes `request.input_bytes`, invokes `export_name(ptr, len) -> i64`,
    /// parses the borrowed guest output slice directly via `decode_output` with zero heap copy,
    /// and collects [`WasmExecutionMetrics`] before dropping the isolated store.
    fn execute_guest_exchange<T>(
        &self,
        request: GuestExchangeRequest<'_>,
        decode_output: impl FnOnce(&[u8]) -> Result<T, PluginError>,
    ) -> Result<(T, WasmExecutionMetrics), PluginError> {
        let GuestExchangeRequest {
            cache_key,
            export_name,
            file_input,
            input_bytes,
            limits,
            load_module_bytes,
        } = request;
        if input_bytes.len() > limits.max_input_bytes {
            return Err(PluginError::WasmPayloadTooLarge {
                length: input_bytes.len(),
                max_length: limits.max_input_bytes,
            });
        }

        let (mut store, instance, memory, cache_hit) =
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

        let output_slice = read_packed_guest_output_slice(&store, memory, packed_result, limits)?;
        let output_bytes = output_slice.len();
        let decoded = decode_output(output_slice)?;
        let remaining_fuel = store.get_fuel().unwrap_or(0);
        let metrics = WasmExecutionMetrics {
            cache_hit,
            file_bytes_read: store.data().total_bytes_read,
            fuel_consumed: limits.max_fuel.saturating_sub(remaining_fuel),
            input_bytes: input_bytes.len(),
            output_bytes,
            peak_linear_memory_bytes: memory.data_size(&store),
        };
        Ok((decoded, metrics))
    }

    /// Instantiates a fresh isolated sandbox store with fuel metering, memory and table caps, and
    /// the module's immutable `stratomicon_host` file-slicing linker.
    fn instantiate_sandboxed_module(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        file_input: &WasmFileInput,
        limits: &WasmSandboxLimits,
    ) -> Result<(Store<SandboxStoreState>, Instance, Memory, bool), PluginError> {
        let (compiled, cache_hit) = self.compile_or_get_module_with_hit(
            cache_key,
            load_module_bytes,
            limits.max_module_bytes,
        )?;
        let max_table_elements = compute_max_table_elements(limits.max_memory_bytes);
        if compiled.total_element_items > max_table_elements.saturating_mul(MAX_WASM_TABLES) {
            return Err(PluginError::WasmExecutionFailed {
                reason: "module element segments exceed sandbox table limit".into(),
            });
        }
        let scoped_file = OpenedScopedFile::open(file_input)?;
        let store_limits = StoreLimitsBuilder::new()
            .memory_size(limits.max_memory_bytes)
            .table_elements(max_table_elements)
            .instances(MAX_WASM_INSTANCES)
            .memories(MAX_WASM_MEMORIES)
            .tables(MAX_WASM_TABLES)
            .trap_on_grow_failure(true)
            .build();
        let mut store = Store::new(
            &compiled.engine,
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

        let instance = compiled
            .linker
            .instantiate_and_start(&mut store, &compiled.module)
            .map_err(|error| map_wasmi_trap(&error))?;
        let memory = instance
            .get_memory(&store, GUEST_MEMORY_EXPORT)
            .ok_or_else(|| PluginError::WasmExecutionFailed {
                reason: "guest module does not export linear memory".into(),
            })?;

        Ok((store, instance, memory, cache_hit))
    }
}

impl Default for WasmiEngine {
    fn default() -> Self {
        Self::new()
    }
}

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
        self.invoke_command_with_metrics(
            cache_key,
            load_module_bytes,
            command,
            payload,
            file_input,
            limits,
        )
        .map(|(data, _)| data)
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
        self.execute_guest_exchange(
            GuestExchangeRequest {
                cache_key,
                export_name: GUEST_SYNC_HOOK_EXPORT,
                file_input: &WasmFileInput::None,
                input_bytes: &input_bytes,
                limits,
                load_module_bytes,
            },
            |output_slice| {
                serde_json::from_slice(output_slice).map_err(|_| PluginError::WasmExecutionFailed {
                    reason: "guest returned malformed SyncDecision JSON".into(),
                })
            },
        )
        .map(|(decision, _)| decision)
    }

    fn plugin_info(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        limits: &WasmSandboxLimits,
    ) -> Result<WasmPluginInfo, PluginError> {
        let (mut store, instance, memory, _) = self.instantiate_sandboxed_module(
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
        let raw_json = read_packed_guest_output_slice(&store, memory, packed, limits)?;
        let info: WasmPluginInfo =
            serde_json::from_slice(raw_json).map_err(|_| PluginError::WasmExecutionFailed {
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

/// Borrowed parameters describing one host-to-guest ABI `v2` memory exchange.
struct GuestExchangeRequest<'a> {
    cache_key: &'a WasmModuleCacheKey,
    export_name: &'a str,
    file_input: &'a WasmFileInput,
    input_bytes: &'a [u8],
    limits: &'a WasmSandboxLimits,
    load_module_bytes: WasmModuleLoader<'a>,
}

/// Panic-safe RAII guard ensuring an in-flight compilation slot is always removed and waiters
/// notified even when compilation errors out or unwinds.
struct InFlightCompileGuard<'a> {
    completed: bool,
    in_flight: &'a Mutex<BTreeMap<WasmModuleCacheKey, Arc<InFlightCompileSlot>>>,
    key: WasmModuleCacheKey,
    slot: Arc<InFlightCompileSlot>,
}

impl<'a> InFlightCompileGuard<'a> {
    /// Creates an armed guard bound to `slot` for `key`.
    const fn new(
        in_flight: &'a Mutex<BTreeMap<WasmModuleCacheKey, Arc<InFlightCompileSlot>>>,
        key: WasmModuleCacheKey,
        slot: Arc<InFlightCompileSlot>,
    ) -> Self {
        Self {
            completed: false,
            in_flight,
            key,
            slot,
        }
    }

    /// Completes the in-flight compilation, publishing `outcome` to waiting threads.
    fn complete(mut self, outcome: Option<(Arc<CompiledModuleEntry>, usize)>) {
        self.completed = true;
        release_in_flight_slot(self.in_flight, &self.key, &self.slot, outcome);
    }
}

impl Drop for InFlightCompileGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            release_in_flight_slot(self.in_flight, &self.key, &self.slot, None);
        }
    }
}

/// Shared synchronization slot for one in-flight cold compilation of a [`WasmModuleCacheKey`].
#[derive(Debug)]
struct InFlightCompileSlot {
    condvar: Condvar,
    state: Mutex<InFlightCompileState>,
}

impl InFlightCompileSlot {
    /// Creates a new in-flight compilation slot initially in [`InFlightCompileState::Compiling`].
    const fn new() -> Self {
        Self {
            condvar: Condvar::new(),
            state: Mutex::new(InFlightCompileState::Compiling),
        }
    }

    /// Blocks until the leader thread finishes compiling and returns the published compiled entry
    /// paired with its raw module byte length, or `None` when the leader failed or was invalidated.
    fn wait_for_outcome(&self) -> Option<(Arc<CompiledModuleEntry>, usize)> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            match &*state {
                InFlightCompileState::Compiling => {
                    state = self
                        .condvar
                        .wait(state)
                        .unwrap_or_else(PoisonError::into_inner);
                }
                InFlightCompileState::Finished(outcome) => {
                    return outcome
                        .as_ref()
                        .map(|(compiled, raw_len)| (Arc::clone(compiled), *raw_len));
                }
            }
        }
    }
}

/// Lifecycle state stored inside [`InFlightCompileSlot`].
#[derive(Debug)]
enum InFlightCompileState {
    /// Leader thread is actively loading, pre-scanning, and compiling the WASM module.
    Compiling,
    /// Leader finished and published an optional `(compiled, raw_module_len)` result.
    Finished(Option<(Arc<CompiledModuleEntry>, usize)>),
}

/// Zero-allocation linear cursor over raw WebAssembly binary bytes for compile-time pre-scanning.
struct WasmByteCursor<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> WasmByteCursor<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn is_empty(&self) -> bool {
        self.offset >= self.bytes.len()
    }

    fn read_byte(&mut self) -> Result<u8, PluginError> {
        let byte = *self
            .bytes
            .get(self.offset)
            .ok_or_else(invalid_wasm_module_error)?;
        self.offset += 1;
        Ok(byte)
    }

    fn read_slice(&mut self, length: usize) -> Result<&'a [u8], PluginError> {
        let end = self
            .offset
            .checked_add(length)
            .ok_or_else(invalid_wasm_module_error)?;
        let slice = self
            .bytes
            .get(self.offset..end)
            .ok_or_else(invalid_wasm_module_error)?;
        self.offset = end;
        Ok(slice)
    }

    fn read_uleb128_u32(&mut self) -> Result<u32, PluginError> {
        let mut result: u32 = 0;
        let mut shift: u32 = 0;
        loop {
            let byte = self.read_byte()?;
            if shift == 28 && (byte & 0xF0) != 0 {
                return Err(invalid_wasm_module_error());
            }
            result |= u32::from(byte & 0x7F) << shift;
            if (byte & 0x80) == 0 {
                return Ok(result);
            }
            shift += 7;
        }
    }

    fn skip_const_expr(&mut self) -> Result<(), PluginError> {
        loop {
            match self.read_byte()? {
                0x0B => return Ok(()),
                0x23 | 0xD2 => {
                    let _ = self.read_uleb128_u32()?;
                }
                0x41 => self.skip_sleb128(32)?,
                0x42 => self.skip_sleb128(64)?,
                0x43 => {
                    let _ = self.read_slice(4)?;
                }
                0x44 => {
                    let _ = self.read_slice(8)?;
                }
                0xD0 => {
                    let heap_type = self.read_byte()?;
                    if !matches!(heap_type, 0x6F | 0x70) {
                        return Err(invalid_wasm_module_error());
                    }
                }
                _ => return Err(invalid_wasm_module_error()),
            }
        }
    }

    fn skip_ref_type(&mut self) -> Result<(), PluginError> {
        match self.read_byte()? {
            0x6F | 0x70 => Ok(()),
            0x63 | 0x64 => {
                let heap_type = self.read_byte()?;
                if matches!(heap_type, 0x6F | 0x70) {
                    Ok(())
                } else {
                    Err(invalid_wasm_module_error())
                }
            }
            _ => Err(invalid_wasm_module_error()),
        }
    }

    fn skip_sleb128(&mut self, max_bits: u32) -> Result<(), PluginError> {
        let mut shift: u32 = 0;
        loop {
            let byte = self.read_byte()?;
            let remaining = max_bits.saturating_sub(shift);
            if remaining < 7 {
                if (byte & 0x80) != 0 {
                    return Err(invalid_wasm_module_error());
                }
                let sign_bit = 1_u8 << (remaining - 1);
                let unused_mask = 0x7F_u8 & !((1_u8 << remaining) - 1);
                let expected_unused = if (byte & sign_bit) != 0 {
                    unused_mask
                } else {
                    0
                };
                if (byte & unused_mask) != expected_unused {
                    return Err(invalid_wasm_module_error());
                }
                return Ok(());
            }
            if (byte & 0x80) == 0 {
                return Ok(());
            }
            shift += 7;
        }
    }
}

/// Builds a fresh per-module `wasmi` [`Engine`] with eager compilation, deterministic instruction
/// fuel metering, bounded stack caching, disabled `extended-const`, and [`EnforcedLimits::strict`].
fn build_sandbox_engine() -> Engine {
    let mut configuration = Config::default();
    configuration.compilation_mode(CompilationMode::Eager);
    configuration.consume_fuel(true);
    configuration.enforced_limits(EnforcedLimits::strict());
    configuration.set_max_cached_stacks(MAX_CACHED_STACKS_PER_MODULE);
    configuration.wasm_extended_const(false);
    Engine::new(&configuration)
}

/// Derives the per-table element cap from `max_memory_bytes`, bounded by [`MAX_WASM_TABLE_ELEMENTS`].
fn compute_max_table_elements(max_memory_bytes: usize) -> usize {
    let bytes_per_element_across_tables = MAX_WASM_TABLES * WASM_TABLE_ELEMENT_ACCOUNTING_BYTES;
    (max_memory_bytes / bytes_per_element_across_tables).min(MAX_WASM_TABLE_ELEMENTS)
}

/// Returns the sanitized validation error used when raw WASM pre-scan or compilation rejects a module.
fn invalid_wasm_module_error() -> PluginError {
    PluginError::WasmExecutionFailed {
        reason: "module validation or compilation failed".into(),
    }
}

/// Converts a `wasmi` trap or instantiation error into a sanitized, path-free [`PluginError`].
fn map_wasmi_trap(error: &wasmi::Error) -> PluginError {
    if let Some(trap_code) = error.as_trap_code() {
        let reason = match trap_code {
            TrapCode::OutOfFuel => "execution fuel budget exhausted",
            TrapCode::StackOverflow => "guest call stack overflow",
            TrapCode::GrowthOperationLimited | TrapCode::OutOfSystemMemory => {
                "guest memory or table growth limit exceeded"
            }
            TrapCode::MemoryOutOfBounds => "guest linear memory access out of bounds",
            TrapCode::TableOutOfBounds => "guest table access out of bounds",
            TrapCode::UnreachableCodeReached => "guest executed unreachable instruction",
            TrapCode::IntegerDivisionByZero => "guest integer division by zero",
            TrapCode::IntegerOverflow | TrapCode::BadConversionToInteger => {
                "guest integer arithmetic overflow"
            }
            TrapCode::IndirectCallToNull | TrapCode::BadSignature => "guest invalid indirect call",
        };
        return PluginError::WasmExecutionFailed {
            reason: reason.into(),
        };
    }
    match error.kind() {
        ErrorKind::Fuel(_) => PluginError::WasmExecutionFailed {
            reason: "execution fuel budget exhausted".into(),
        },
        ErrorKind::Linker(_) => PluginError::WasmExecutionFailed {
            reason: "disallowed host import rejected by sandbox".into(),
        },
        ErrorKind::Memory(_) | ErrorKind::Table(_) => PluginError::WasmExecutionFailed {
            reason: "guest memory or table growth limit exceeded".into(),
        },
        _ => PluginError::WasmExecutionFailed {
            reason: "guest trapped during sandboxed execution".into(),
        },
    }
}

/// Borrows a packed `(ptr << 32) | len` output slice directly from guest linear memory,
/// validating output size and linear memory bounds with zero heap allocation or copying.
fn read_packed_guest_output_slice<'a>(
    store: &'a Store<SandboxStoreState>,
    memory: Memory,
    packed: i64,
    limits: &WasmSandboxLimits,
) -> Result<&'a [u8], PluginError> {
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

    let output_end = output_pointer.checked_add(output_length).ok_or_else(|| {
        PluginError::WasmExecutionFailed {
            reason: "guest output buffer out of linear memory bounds".into(),
        }
    })?;
    memory
        .data(store)
        .get(output_pointer..output_end)
        .ok_or_else(|| PluginError::WasmExecutionFailed {
            reason: "guest output buffer out of linear memory bounds".into(),
        })
}

/// Removes `key` from `in_flight` when still mapped to `slot`, stores `outcome`, and wakes all
/// threads waiting on `slot`.
fn release_in_flight_slot(
    in_flight: &Mutex<BTreeMap<WasmModuleCacheKey, Arc<InFlightCompileSlot>>>,
    key: &WasmModuleCacheKey,
    slot: &Arc<InFlightCompileSlot>,
    outcome: Option<(Arc<CompiledModuleEntry>, usize)>,
) {
    {
        let mut pending = in_flight.lock().unwrap_or_else(PoisonError::into_inner);
        if pending
            .get(key)
            .is_some_and(|existing| Arc::ptr_eq(existing, slot))
        {
            pending.remove(key);
        }
    }
    let mut state = slot.state.lock().unwrap_or_else(PoisonError::into_inner);
    *state = InFlightCompileState::Finished(outcome);
    slot.condvar.notify_all();
}

/// Scans one raw WASM Element section (`id = 9`), bounding segment count and cumulative items
/// across all active, passive, and declared segments before `wasmi` allocates `ConstExpr` storage.
fn scan_element_section(
    payload: &[u8],
    total_segments: &mut usize,
    total_items: &mut usize,
) -> Result<(), PluginError> {
    let mut cursor = WasmByteCursor::new(payload);
    let segment_count = cursor.read_uleb128_u32()?;
    let segment_count_usize =
        usize::try_from(segment_count).map_err(|_| invalid_wasm_module_error())?;
    *total_segments = total_segments.saturating_add(segment_count_usize);
    if *total_segments > MAX_WASM_ELEMENT_SEGMENTS {
        return Err(invalid_wasm_module_error());
    }

    for _ in 0..segment_count_usize {
        let flags = cursor.read_uleb128_u32()?;
        if (flags & !0b111) != 0 {
            return Err(invalid_wasm_module_error());
        }
        let is_passive_or_declared = (flags & 0b001) != 0;
        let has_explicit_table_or_declared = (flags & 0b010) != 0;
        let uses_expressions = (flags & 0b100) != 0;

        if !is_passive_or_declared {
            if has_explicit_table_or_declared {
                let _ = cursor.read_uleb128_u32()?;
            }
            cursor.skip_const_expr()?;
        }

        if (flags & 0b011) != 0 {
            if uses_expressions {
                cursor.skip_ref_type()?;
            } else if cursor.read_byte()? != 0x00 {
                return Err(invalid_wasm_module_error());
            }
        }

        let item_count = cursor.read_uleb128_u32()?;
        let item_count_usize =
            usize::try_from(item_count).map_err(|_| invalid_wasm_module_error())?;
        *total_items = total_items.saturating_add(item_count_usize);
        if *total_items > MAX_WASM_ELEMENT_ITEMS {
            return Err(invalid_wasm_module_error());
        }

        if uses_expressions {
            for _ in 0..item_count_usize {
                cursor.skip_const_expr()?;
            }
        } else {
            for _ in 0..item_count_usize {
                let _ = cursor.read_uleb128_u32()?;
            }
        }
    }

    if !cursor.is_empty() {
        return Err(invalid_wasm_module_error());
    }
    Ok(())
}

/// Performs a linear zero-allocation pre-scan over WASM binary sections to bound cumulative
/// Element section items before calling [`Module::new`].
fn scan_wasm_element_items(module_bytes: &[u8]) -> Result<usize, PluginError> {
    let mut cursor = WasmByteCursor::new(module_bytes);
    if cursor.read_slice(WASM_BINARY_HEADER.len())? != WASM_BINARY_HEADER {
        return Err(invalid_wasm_module_error());
    }
    let mut total_segments: usize = 0;
    let mut total_items: usize = 0;
    while !cursor.is_empty() {
        let section_id = cursor.read_byte()?;
        let section_len = cursor.read_uleb128_u32()?;
        let section_len_usize =
            usize::try_from(section_len).map_err(|_| invalid_wasm_module_error())?;
        let payload = cursor.read_slice(section_len_usize)?;
        if section_id == WASM_ELEMENT_SECTION_ID {
            scan_element_section(payload, &mut total_segments, &mut total_items)?;
        }
    }
    Ok(total_items)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    use serde_json::json;

    use super::*;

    static TEST_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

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
    fn wasmi_engine_skips_loader_on_cache_hit_and_evicts_lru_and_by_plugin() {
        let wasm_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
            .join("app-pdf")
            .join("pdf_toolkit.wasm");
        let wasm_bytes = fs::read(&wasm_path).expect("read bundled pdf_toolkit.wasm");
        let engine = WasmiEngine::with_cache_capacity(2);
        let limits = WasmSandboxLimits::default();
        let pdf_key =
            WasmModuleCacheKey::from_package("app-pdf", "digest-app-pdf", "pdf_toolkit.wasm");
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

        engine.evict_plugin("app-pdf");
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
            .join("app-pdf")
            .join("pdf_toolkit.wasm");
        let wasm_bytes = fs::read(&wasm_path).expect("read bundled pdf_toolkit.wasm");
        let engine = WasmiEngine::new();
        let limits = WasmSandboxLimits::default();
        let key = WasmModuleCacheKey::from_inline(Some("app-pdf"), &wasm_bytes);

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
        assert_eq!(mem_result["pageCount"], json!(2));
        assert_eq!(mem_result["estimatedPageCount"], json!(2));

        let sequence = TEST_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temp_pdf = std::env::temp_dir().join(format!(
            "stratomicon-abi-v2-test-{}-{sequence}.pdf",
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

    #[test]
    fn wasmi_engine_enforces_max_module_bytes_on_cache_hit_and_skips_reinsert_after_eviction() {
        let engine = WasmiEngine::with_cache_capacity(4);
        let key = WasmModuleCacheKey::from_package("plug-a", "digest-a", "a.wasm");
        let bytes = minimal_valid_wasm("size-and-gen-check");
        let raw_len = bytes.len();

        engine
            .compile_or_get_module(&key, &mut || Ok(bytes.clone()), raw_len)
            .expect("exact max_module_bytes must compile and cache");
        assert_eq!(engine.cached_module_count(), 1);

        let too_large = engine
            .compile_or_get_module(
                &key,
                &mut || Err(PluginError::WasmArtifactMissing),
                raw_len - 1,
            )
            .expect_err("cache hit exceeding tighter max_module_bytes must fail");
        assert!(
            matches!(
                too_large,
                PluginError::WasmModuleTooLarge {
                    length,
                    max_length,
                } if length == raw_len && max_length == raw_len - 1
            ),
            "expected WasmModuleTooLarge on cache hit, got {too_large:?}"
        );

        engine.clear_cache();
        assert_eq!(engine.cached_module_count(), 0);
        let evicted_during_load = engine.compile_or_get_module(
            &key,
            &mut || {
                engine.evict_plugin("plug-a");
                Ok(bytes.clone())
            },
            raw_len,
        );
        assert!(evicted_during_load.is_ok());
        assert_eq!(
            engine.cached_module_count(),
            0,
            "module compiled across concurrent evict_plugin must not be re-inserted"
        );

        let cleared_during_load = engine.compile_or_get_module(
            &key,
            &mut || {
                engine.clear_cache();
                Ok(bytes.clone())
            },
            raw_len,
        );
        assert!(cleared_during_load.is_ok());
        assert_eq!(
            engine.cached_module_count(),
            0,
            "module compiled across concurrent clear_cache must not be re-inserted"
        );
    }

    fn push_uleb128(output: &mut Vec<u8>, mut value: u32) {
        loop {
            let mut byte = u8::try_from(value & 0x7F).expect("masked 7 bits fit u8");
            value >>= 7;
            if value != 0 {
                byte |= 0x80;
            }
            output.push(byte);
            if value == 0 {
                break;
            }
        }
    }

    fn push_i32_sleb128(output: &mut Vec<u8>, mut value: i32) {
        loop {
            let byte = u8::try_from(value & 0x7F).expect("masked 7 bits fit u8");
            value >>= 7;
            let done = (value == 0 && (byte & 0x40) == 0) || (value == -1 && (byte & 0x40) != 0);
            output.push(if done { byte } else { byte | 0x80 });
            if done {
                break;
            }
        }
    }

    fn push_i64_sleb128(output: &mut Vec<u8>, mut value: i64) {
        loop {
            let byte = u8::try_from(value & 0x7F).expect("masked 7 bits fit u8");
            value >>= 7;
            let done = (value == 0 && (byte & 0x40) == 0) || (value == -1 && (byte & 0x40) != 0);
            output.push(if done { byte } else { byte | 0x80 });
            if done {
                break;
            }
        }
    }

    fn push_wasm_section(module: &mut Vec<u8>, section_id: u8, payload: &[u8]) {
        module.push(section_id);
        let section_len = u32::try_from(payload.len()).expect("section length fits u32");
        push_uleb128(module, section_len);
        module.extend_from_slice(payload);
    }

    fn build_info_wasm_with_table(
        table_min: u32,
        grow_delta: Option<i32>,
        info_json: &[u8],
    ) -> Vec<u8> {
        let mut module = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];

        // Type section: type 0 = () -> i64.
        push_wasm_section(&mut module, 1, &[0x01, 0x60, 0x00, 0x01, 0x7E]);

        // Function section: 1 function of type 0.
        push_wasm_section(&mut module, 3, &[0x01, 0x00]);

        // Table section: 1 funcref table with minimum `table_min` and no upper bound.
        let mut table_section = vec![0x01, 0x70, 0x00];
        push_uleb128(&mut table_section, table_min);
        push_wasm_section(&mut module, 4, &table_section);

        // Memory section: 1 linear memory of 1 page (64 KiB).
        push_wasm_section(&mut module, 5, &[0x01, 0x00, 0x01]);

        // Export section: "memory" (mem 0) and "stratomicon_plugin_info" (func 0).
        let mut export_section = vec![0x02];
        export_section.push(u8::try_from(GUEST_MEMORY_EXPORT.len()).expect("memory export len"));
        export_section.extend_from_slice(GUEST_MEMORY_EXPORT.as_bytes());
        export_section.push(0x02);
        export_section.push(0x00);
        export_section.push(u8::try_from(GUEST_PLUGIN_INFO_EXPORT.len()).expect("info export len"));
        export_section.extend_from_slice(GUEST_PLUGIN_INFO_EXPORT.as_bytes());
        export_section.push(0x00);
        export_section.push(0x00);
        push_wasm_section(&mut module, 7, &export_section);

        // Code section: optional table.grow, then return packed (16 << 32) | json.len().
        let mut body = vec![0x00];
        if let Some(delta) = grow_delta {
            body.extend_from_slice(&[0xD0, 0x70, 0x41]);
            push_i32_sleb128(&mut body, delta);
            body.extend_from_slice(&[0xFC, 0x0F, 0x00, 0x1A]);
        }
        let packed_bits = (16_u64 << 32) | u64::try_from(info_json.len()).expect("json len");
        let packed_signed = i64::from_ne_bytes(packed_bits.to_ne_bytes());
        body.push(0x42);
        push_i64_sleb128(&mut body, packed_signed);
        body.push(0x0B);

        let mut code_section = vec![0x01];
        push_uleb128(
            &mut code_section,
            u32::try_from(body.len()).expect("body len fits u32"),
        );
        code_section.extend_from_slice(&body);
        push_wasm_section(&mut module, 10, &code_section);

        // Data section: active segment writing info_json at linear memory offset 16.
        let mut data_section = vec![0x01, 0x00, 0x41, 0x10, 0x0B];
        push_uleb128(
            &mut data_section,
            u32::try_from(info_json.len()).expect("json len fits u32"),
        );
        data_section.extend_from_slice(info_json);
        push_wasm_section(&mut module, 11, &data_section);

        module
    }

    fn build_empty_functions_wasm(function_count: u32) -> Vec<u8> {
        let mut module = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];
        push_wasm_section(&mut module, 1, &[0x01, 0x60, 0x00, 0x00]);

        let count_usize = usize::try_from(function_count).expect("function count fits usize");
        let mut function_section = Vec::with_capacity(count_usize + 5);
        push_uleb128(&mut function_section, function_count);
        function_section.resize(function_section.len() + count_usize, 0x00);
        push_wasm_section(&mut module, 3, &function_section);

        let mut code_section = Vec::with_capacity(count_usize * 3 + 5);
        push_uleb128(&mut code_section, function_count);
        for _ in 0..count_usize {
            code_section.extend_from_slice(&[0x02, 0x00, 0x0B]);
        }
        push_wasm_section(&mut module, 10, &code_section);
        module
    }

    fn build_globals_flood_wasm(global_count: u32) -> Vec<u8> {
        let mut module = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];
        let count_usize = usize::try_from(global_count).expect("global count fits usize");
        let mut global_section = Vec::with_capacity(count_usize * 5 + 5);
        push_uleb128(&mut global_section, global_count);
        for _ in 0..count_usize {
            global_section.extend_from_slice(&[0x7F, 0x00, 0x41, 0x00, 0x0B]);
        }
        push_wasm_section(&mut module, 6, &global_section);
        module
    }

    fn extract_total_wasmi_len_funcs(debug_output: &str) -> usize {
        const NEEDLE: &str = "len_funcs: ";
        let mut remaining = debug_output;
        let mut total = 0_usize;
        while let Some(position) = remaining.find(NEEDLE) {
            let after = &remaining[position + NEEDLE.len()..];
            let digits_len = after.bytes().take_while(u8::is_ascii_digit).count();
            if digits_len > 0 {
                let parsed: usize = after[..digits_len]
                    .parse()
                    .expect("wasmi len_funcs must parse as usize");
                total = total.saturating_add(parsed);
            }
            remaining = &after[digits_len..];
        }
        total
    }

    #[test]
    fn wasmi_engine_rejects_oversized_initial_table_and_runtime_table_grow() {
        let json =
            br#"{"abiVersion":2,"pluginId":"table-test","version":"0.1.0","commands":[],"hooks":[]}"#;
        let engine = WasmiEngine::new();
        let tight_limits = WasmSandboxLimits {
            max_memory_bytes: 65_536,
            max_fuel: 1_000,
            ..WasmSandboxLimits::default()
        };

        // Baseline: small valid table succeeds under tight limits.
        let small_table_wasm = build_info_wasm_with_table(34, None, json);
        let small_key = WasmModuleCacheKey::from_inline(Some("table-small"), &small_table_wasm);
        let small_info = engine
            .plugin_info(
                &small_key,
                &mut || Ok(small_table_wasm.clone()),
                &tight_limits,
            )
            .expect("small funcref table must succeed under tight limits");
        assert_eq!(small_info.plugin_id, "table-test");

        // Initial table declaration exceeding tight max_memory_bytes must be rejected.
        let huge_table_wasm = build_info_wasm_with_table(2_097_152, None, json);
        let huge_key = WasmModuleCacheKey::from_inline(Some("table-huge"), &huge_table_wasm);
        let huge_result = engine.plugin_info(
            &huge_key,
            &mut || Ok(huge_table_wasm.clone()),
            &tight_limits,
        );
        assert!(
            matches!(huge_result, Err(PluginError::WasmExecutionFailed { .. })),
            "oversized initial table must be rejected by StoreLimits::table_elements, got {huge_result:?}"
        );

        // Initial table declaration exceeding default ceiling must be rejected even under default limits.
        let default_limits = WasmSandboxLimits::default();
        let over_cap_wasm = build_info_wasm_with_table(65_536, None, json);
        let over_cap_key = WasmModuleCacheKey::from_inline(Some("table-cap"), &over_cap_wasm);
        let over_cap_result = engine.plugin_info(
            &over_cap_key,
            &mut || Ok(over_cap_wasm.clone()),
            &default_limits,
        );
        assert!(
            matches!(over_cap_result, Err(PluginError::WasmExecutionFailed { .. })),
            "table initial size above hard cap must be rejected under default limits, got {over_cap_result:?}"
        );

        // Runtime table.grow exceeding table_elements cap must trap and fail.
        let grow_wasm = build_info_wasm_with_table(1, Some(32_768), json);
        let grow_key = WasmModuleCacheKey::from_inline(Some("table-grow"), &grow_wasm);
        let grow_result =
            engine.plugin_info(&grow_key, &mut || Ok(grow_wasm.clone()), &default_limits);
        assert!(
            matches!(grow_result, Err(PluginError::WasmExecutionFailed { .. })),
            "runtime table.grow exceeding table_elements cap must fail, got {grow_result:?}"
        );
    }

    #[test]
    fn wasmi_engine_reclaims_code_map_on_eviction_and_enforces_compile_limits() {
        let wasm_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
            .join("app-pdf")
            .join("pdf_toolkit.wasm");
        let wasm_bytes = fs::read(&wasm_path).expect("read bundled pdf_toolkit.wasm");
        let engine = WasmiEngine::with_cache_capacity(2);
        let limits = WasmSandboxLimits::default();
        let pdf_key =
            WasmModuleCacheKey::from_package("app-pdf", "digest-app-pdf", "pdf_toolkit.wasm");

        engine
            .plugin_info(&pdf_key, &mut || Ok(wasm_bytes.clone()), &limits)
            .expect("first pdf_toolkit.wasm compile must succeed");
        let funcs_after_one = extract_total_wasmi_len_funcs(&format!("{engine:?}"));
        assert!(
            funcs_after_one > 0,
            "cached compiled module must report positive CodeMap len_funcs"
        );

        engine.clear_cache();
        assert_eq!(engine.cached_module_count(), 0);
        for cycle in 0..2 {
            engine
                .plugin_info(&pdf_key, &mut || Ok(wasm_bytes.clone()), &limits)
                .expect("recompile after clear_cache must succeed");
            engine.clear_cache();
            let remaining = extract_total_wasmi_len_funcs(&format!("{engine:?}"));
            assert_eq!(
                remaining, 0,
                "clear_cache cycle {cycle} must drop Engine CodeMap instead of leaking {remaining} funcs"
            );
        }

        // Targeted evict_plugin must also release the evicted module's CodeMap.
        engine
            .plugin_info(&pdf_key, &mut || Ok(wasm_bytes.clone()), &limits)
            .expect("compile before evict_plugin");
        engine.evict_plugin("app-pdf");
        assert_eq!(engine.cached_module_count(), 0);
        assert_eq!(
            extract_total_wasmi_len_funcs(&format!("{engine:?}")),
            0,
            "evict_plugin must drop per-module Engine CodeMap immediately"
        );

        // Zero-capacity cache must not accumulate compiled functions.
        let uncached_engine = WasmiEngine::with_cache_capacity(0);
        uncached_engine
            .plugin_info(&pdf_key, &mut || Ok(wasm_bytes.clone()), &limits)
            .expect("zero-capacity execution must succeed");
        assert_eq!(uncached_engine.cached_module_count(), 0);
        assert_eq!(
            extract_total_wasmi_len_funcs(&format!("{uncached_engine:?}")),
            0,
            "zero-capacity engine must drop per-module Engine immediately after call"
        );

        // LRU eviction must drop evicted module's Engine CodeMap.
        let single_slot_engine = WasmiEngine::with_cache_capacity(1);
        single_slot_engine
            .plugin_info(&pdf_key, &mut || Ok(wasm_bytes.clone()), &limits)
            .expect("compile pdf into single-slot LRU");
        let evictor_bytes = minimal_valid_wasm("evictor");
        let evictor_key = WasmModuleCacheKey::from_package("other", "digest-other", "o.wasm");
        single_slot_engine
            .compile_or_get_module(
                &evictor_key,
                &mut || Ok(evictor_bytes.clone()),
                limits.max_module_bytes,
            )
            .expect("evictor module compiles and evicts pdf");
        assert_eq!(
            extract_total_wasmi_len_funcs(&format!("{single_slot_engine:?}")),
            0,
            "LRU eviction must drop evicted module Engine CodeMap"
        );

        // EnforcedLimits must reject function floods and global floods during compilation.
        let function_flood = build_empty_functions_wasm(50_000);
        let function_flood_key =
            WasmModuleCacheKey::from_inline(Some("func-flood"), &function_flood);
        let function_flood_result = engine.plugin_info(
            &function_flood_key,
            &mut || Ok(function_flood.clone()),
            &limits,
        );
        assert!(
            matches!(
                function_flood_result,
                Err(PluginError::WasmExecutionFailed { .. })
            ),
            "50_000-function flood must be rejected by EnforcedLimits, got {function_flood_result:?}"
        );

        let global_flood = build_globals_flood_wasm(2_000);
        let global_flood_key = WasmModuleCacheKey::from_inline(Some("glob-flood"), &global_flood);
        let global_flood_result =
            engine.plugin_info(&global_flood_key, &mut || Ok(global_flood.clone()), &limits);
        assert!(
            matches!(
                global_flood_result,
                Err(PluginError::WasmExecutionFailed { .. })
            ),
            "2_000-global flood must be rejected by EnforcedLimits, got {global_flood_result:?}"
        );

        // Weak handle proves per-module CompiledModuleEntry (Engine + CodeMap) is dropped
        // immediately when evicted and survives in-flight references until callers drop them.
        let compiled_arc = engine
            .compile_or_get_module(
                &pdf_key,
                &mut || Ok(wasm_bytes.clone()),
                limits.max_module_bytes,
            )
            .expect("compile for weak-drop verification");
        let weak_entry = Arc::downgrade(&compiled_arc);
        assert!(weak_entry.upgrade().is_some());
        engine.clear_cache();
        assert!(
            weak_entry.upgrade().is_some(),
            "in-flight handle must stay alive across concurrent clear_cache"
        );
        drop(compiled_arc);
        assert!(
            weak_entry.upgrade().is_none(),
            "dropping last in-flight handle after clear_cache must drop Engine and CodeMap"
        );
    }

    #[test]
    fn compute_max_table_elements_bounds_extreme_memory_limits() {
        assert_eq!(compute_max_table_elements(0), 0);
        assert_eq!(compute_max_table_elements(15), 0);
        assert_eq!(compute_max_table_elements(16), 1);
        assert_eq!(compute_max_table_elements(65_536), 4_096);
        assert_eq!(
            compute_max_table_elements(WasmSandboxLimits::default().max_memory_bytes),
            MAX_WASM_TABLE_ELEMENTS
        );
        assert_eq!(
            compute_max_table_elements(usize::MAX),
            MAX_WASM_TABLE_ELEMENTS
        );
    }

    fn build_info_wasm_with_element_section(
        element_section_payload: &[u8],
        info_json: &[u8],
    ) -> Vec<u8> {
        let mut module = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];
        push_wasm_section(&mut module, 1, &[0x01, 0x60, 0x00, 0x01, 0x7E]);
        push_wasm_section(&mut module, 3, &[0x01, 0x00]);
        push_wasm_section(&mut module, 5, &[0x01, 0x00, 0x01]);

        let mut export_section = vec![0x02];
        export_section.push(u8::try_from(GUEST_MEMORY_EXPORT.len()).expect("memory export len"));
        export_section.extend_from_slice(GUEST_MEMORY_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x02, 0x00]);
        export_section.push(u8::try_from(GUEST_PLUGIN_INFO_EXPORT.len()).expect("info export len"));
        export_section.extend_from_slice(GUEST_PLUGIN_INFO_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x00, 0x00]);
        push_wasm_section(&mut module, 7, &export_section);

        push_wasm_section(&mut module, 9, element_section_payload);

        let mut body = vec![0x00, 0x42];
        let packed_bits = (16_u64 << 32) | u64::try_from(info_json.len()).expect("json len");
        let packed_signed = i64::from_ne_bytes(packed_bits.to_ne_bytes());
        push_i64_sleb128(&mut body, packed_signed);
        body.push(0x0B);
        let mut code_section = vec![0x01];
        push_uleb128(
            &mut code_section,
            u32::try_from(body.len()).expect("body len fits u32"),
        );
        code_section.extend_from_slice(&body);
        push_wasm_section(&mut module, 10, &code_section);

        let mut data_section = vec![0x01, 0x00, 0x41, 0x10, 0x0B];
        push_uleb128(
            &mut data_section,
            u32::try_from(info_json.len()).expect("json len fits u32"),
        );
        data_section.extend_from_slice(info_json);
        push_wasm_section(&mut module, 11, &data_section);
        module
    }

    #[test]
    fn wasmi_engine_rejects_extended_const_without_host_stack_overflow() {
        let info_json =
            br#"{"abiVersion":2,"pluginId":"ext-const","version":"0.1.0","commands":[],"hooks":[]}"#;

        // Even a single extended-const arithmetic op in a global initializer must be rejected.
        let mut small_module = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];
        push_wasm_section(&mut small_module, 1, &[0x01, 0x60, 0x00, 0x01, 0x7E]);
        push_wasm_section(&mut small_module, 3, &[0x01, 0x00]);
        push_wasm_section(&mut small_module, 5, &[0x01, 0x00, 0x01]);
        push_wasm_section(
            &mut small_module,
            6,
            &[0x01, 0x7F, 0x00, 0x41, 0x01, 0x41, 0x02, 0x6A, 0x0B],
        );
        let mut export_section = vec![0x02];
        export_section.push(u8::try_from(GUEST_MEMORY_EXPORT.len()).expect("memory export len"));
        export_section.extend_from_slice(GUEST_MEMORY_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x02, 0x00]);
        export_section.push(u8::try_from(GUEST_PLUGIN_INFO_EXPORT.len()).expect("info export len"));
        export_section.extend_from_slice(GUEST_PLUGIN_INFO_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x00, 0x00]);
        push_wasm_section(&mut small_module, 7, &export_section);
        let mut body = vec![0x00, 0x42];
        let packed_bits = (16_u64 << 32) | u64::try_from(info_json.len()).expect("json len");
        push_i64_sleb128(&mut body, i64::from_ne_bytes(packed_bits.to_ne_bytes()));
        body.push(0x0B);
        let mut code_section = vec![0x01];
        push_uleb128(
            &mut code_section,
            u32::try_from(body.len()).expect("body len fits u32"),
        );
        code_section.extend_from_slice(&body);
        push_wasm_section(&mut small_module, 10, &code_section);
        let mut data_section = vec![0x01, 0x00, 0x41, 0x10, 0x0B];
        push_uleb128(
            &mut data_section,
            u32::try_from(info_json.len()).expect("json len fits u32"),
        );
        data_section.extend_from_slice(info_json);
        push_wasm_section(&mut small_module, 11, &data_section);

        let engine = WasmiEngine::new();
        let limits = WasmSandboxLimits::default();
        let small_key = WasmModuleCacheKey::from_inline(Some("ext-const-small"), &small_module);
        let small_result =
            engine.plugin_info(&small_key, &mut || Ok(small_module.clone()), &limits);
        assert!(
            matches!(small_result, Err(PluginError::WasmExecutionFailed { .. })),
            "extended-const arithmetic in global init_expr must be rejected, got {small_result:?}"
        );

        // Deep 200_000-op extended-const chain must be rejected cleanly on a 2 MiB worker stack
        // without causing a host stack overflow during compile, instantiate, or drop.
        let mut deep_module = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];
        let operation_count: usize = 200_000;
        let mut global_section = Vec::with_capacity(6 + operation_count * 3);
        global_section.extend_from_slice(&[0x01, 0x7F, 0x00, 0x41, 0x01]);
        for _ in 0..operation_count {
            global_section.extend_from_slice(&[0x41, 0x01, 0x6A]);
        }
        global_section.push(0x0B);
        push_wasm_section(&mut deep_module, 6, &global_section);

        let worker_result = std::thread::Builder::new()
            .name("wasm-ext-const-check".to_owned())
            .stack_size(2 * 1024 * 1024)
            .spawn(move || {
                let worker_engine = WasmiEngine::new();
                let worker_limits = WasmSandboxLimits::default();
                let deep_key =
                    WasmModuleCacheKey::from_inline(Some("ext-const-crash"), &deep_module);
                worker_engine.plugin_info(
                    &deep_key,
                    &mut || Ok(deep_module.clone()),
                    &worker_limits,
                )
            })
            .expect("spawn worker thread")
            .join()
            .expect("worker thread must not panic or abort");
        assert!(
            matches!(worker_result, Err(PluginError::WasmExecutionFailed { .. })),
            "deep extended-const global chain must fail validation, got {worker_result:?}"
        );
    }

    #[test]
    fn wasmi_engine_rejects_oversized_passive_element_segment_exceeding_table_element_cap() {
        let info_json =
            br#"{"abiVersion":2,"pluginId":"elem-flood","version":"0.1.0","commands":[],"hooks":[]}"#;

        // Passive funcref element segment (flags=0x01, elemkind=0x00) with 200_000 func indices.
        let element_count: u32 = 200_000;
        let mut element_section = Vec::with_capacity(element_count as usize + 10);
        element_section.extend_from_slice(&[0x01, 0x01, 0x00]);
        push_uleb128(&mut element_section, element_count);
        element_section.resize(element_section.len() + element_count as usize, 0x00);
        let module = build_info_wasm_with_element_section(&element_section, info_json);

        let engine = WasmiEngine::new();
        let tight_limits = WasmSandboxLimits {
            max_memory_bytes: 65_536,
            ..WasmSandboxLimits::default()
        };
        let default_limits = WasmSandboxLimits::default();
        let key = WasmModuleCacheKey::from_inline(Some("elem-flood"), &module);

        let tight_result = engine.plugin_info(&key, &mut || Ok(module.clone()), &tight_limits);
        assert!(
            matches!(tight_result, Err(PluginError::WasmExecutionFailed { .. })),
            "200_000-entry passive element segment must fail under tight limits, got {tight_result:?}"
        );

        let default_result = engine.plugin_info(&key, &mut || Ok(module.clone()), &default_limits);
        assert!(
            matches!(default_result, Err(PluginError::WasmExecutionFailed { .. })),
            "200_000-entry passive element segment must fail under default limits, got {default_result:?}"
        );

        // A 10_000-entry passive element segment fits default limits (32_768 cap) but must still
        // fail when invoked under tight max_memory_bytes = 64 KiB (8_192 total element cap), even
        // after being compiled and cached under default limits.
        let medium_count: u32 = 10_000;
        let mut medium_section = Vec::with_capacity(medium_count as usize + 10);
        medium_section.extend_from_slice(&[0x01, 0x01, 0x00]);
        push_uleb128(&mut medium_section, medium_count);
        medium_section.resize(medium_section.len() + medium_count as usize, 0x00);
        let medium_module = build_info_wasm_with_element_section(&medium_section, info_json);
        let medium_key = WasmModuleCacheKey::from_inline(Some("elem-medium"), &medium_module);

        let medium_default = engine.plugin_info(
            &medium_key,
            &mut || Ok(medium_module.clone()),
            &default_limits,
        );
        assert!(
            medium_default.is_ok(),
            "10_000-entry passive element segment should pass under default limits, got {medium_default:?}"
        );
        let medium_tight = engine.plugin_info(
            &medium_key,
            &mut || Err(PluginError::WasmArtifactMissing),
            &tight_limits,
        );
        assert!(
            matches!(medium_tight, Err(PluginError::WasmExecutionFailed { .. })),
            "cached 10_000-entry passive element segment must be rejected under tight 64 KiB limit, got {medium_tight:?}"
        );

        // Multi-segment declared expression elements (flags=0x07, reftype=funcref 0x70,
        // items = ref.null func [0xD0, 0x70, 0x0B]) exceeding cumulative cap across segments.
        let per_segment: u32 = 20_000;
        let mut multi_section = Vec::with_capacity((per_segment as usize) * 6 + 32);
        multi_section.push(0x02);
        for _ in 0..2 {
            multi_section.extend_from_slice(&[0x07, 0x70]);
            push_uleb128(&mut multi_section, per_segment);
            for _ in 0..per_segment {
                multi_section.extend_from_slice(&[0xD0, 0x70, 0x0B]);
            }
        }
        let multi_module = build_info_wasm_with_element_section(&multi_section, info_json);
        let multi_key = WasmModuleCacheKey::from_inline(Some("elem-multi-decl"), &multi_module);
        let multi_result = engine.plugin_info(
            &multi_key,
            &mut || Ok(multi_module.clone()),
            &default_limits,
        );
        assert!(
            matches!(multi_result, Err(PluginError::WasmExecutionFailed { .. })),
            "cumulative 40_000 declared expression elements must be rejected, got {multi_result:?}"
        );
    }

    #[test]
    fn wasmi_engine_fuel_metering_is_deterministic_across_cold_and_warm_cache() {
        let info_json =
            br#"{"abiVersion":2,"pluginId":"fuel-det","version":"0.1.0","commands":[],"hooks":[]}"#;
        let mut module = vec![0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00];
        push_wasm_section(&mut module, 1, &[0x01, 0x60, 0x00, 0x01, 0x7E]);
        push_wasm_section(&mut module, 3, &[0x01, 0x00]);
        push_wasm_section(&mut module, 5, &[0x01, 0x00, 0x01]);

        let mut export_section = vec![0x02];
        export_section.push(u8::try_from(GUEST_MEMORY_EXPORT.len()).expect("memory export len"));
        export_section.extend_from_slice(GUEST_MEMORY_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x02, 0x00]);
        export_section.push(u8::try_from(GUEST_PLUGIN_INFO_EXPORT.len()).expect("info export len"));
        export_section.extend_from_slice(GUEST_PLUGIN_INFO_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x00, 0x00]);
        push_wasm_section(&mut module, 7, &export_section);

        // Body returns immediately (2 executed instructions), followed by 1_000 unreachable nops
        // (~1_015 byte body => ~7_105 lazy translation fuel on cold call under LazyTranslation).
        let mut body = vec![0x00, 0x42];
        let packed_bits = (16_u64 << 32) | u64::try_from(info_json.len()).expect("json len");
        push_i64_sleb128(&mut body, i64::from_ne_bytes(packed_bits.to_ne_bytes()));
        body.push(0x0F);
        body.resize(body.len() + 1_000, 0x01);
        body.push(0x0B);
        let mut code_section = vec![0x01];
        push_uleb128(
            &mut code_section,
            u32::try_from(body.len()).expect("body len fits u32"),
        );
        code_section.extend_from_slice(&body);
        push_wasm_section(&mut module, 10, &code_section);

        let mut data_section = vec![0x01, 0x00, 0x41, 0x10, 0x0B];
        push_uleb128(
            &mut data_section,
            u32::try_from(info_json.len()).expect("json len fits u32"),
        );
        data_section.extend_from_slice(info_json);
        push_wasm_section(&mut module, 11, &data_section);

        let engine = WasmiEngine::new();
        let key = WasmModuleCacheKey::from_inline(Some("fuel-det"), &module);
        let tight_fuel = WasmSandboxLimits {
            max_fuel: 500,
            ..WasmSandboxLimits::default()
        };
        let warm_fuel = WasmSandboxLimits {
            max_fuel: 20_000,
            ..WasmSandboxLimits::default()
        };

        let cold_result = engine.plugin_info(&key, &mut || Ok(module.clone()), &tight_fuel);
        let _ = engine
            .plugin_info(&key, &mut || Ok(module.clone()), &warm_fuel)
            .expect("warm-up call must succeed");
        let warm_result = engine.plugin_info(&key, &mut || Ok(module.clone()), &tight_fuel);
        assert_eq!(
            cold_result.is_ok(),
            warm_result.is_ok(),
            "fuel consumption must not differ between cold and warm cache: cold={cold_result:?}, warm={warm_result:?}"
        );
        assert!(
            cold_result.is_ok(),
            "cold invocation of 2-instruction function must succeed with max_fuel=500, got {cold_result:?}"
        );
    }

    #[test]
    fn wasmi_engine_runs_app_pdf_inspect_and_plan_transform_within_default_sandbox_limits() {
        let wasm_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
            .join("app-pdf")
            .join("pdf_toolkit.wasm");
        let wasm_bytes = fs::read(&wasm_path).expect("read bundled pdf_toolkit.wasm");
        let engine = WasmiEngine::new();
        let limits = WasmSandboxLimits::default();
        let key = WasmModuleCacheKey::from_inline(Some("app-pdf"), &wasm_bytes);

        let info = engine
            .plugin_info(&key, &mut || Ok(wasm_bytes.clone()), &limits)
            .expect("plugin_info must succeed");
        assert_eq!(info.plugin_id, "app-pdf");
        assert_eq!(info.version, "0.15.0");
        assert_eq!(
            info.commands,
            vec!["inspect_pdf".to_owned(), "plan_pdf_transform".to_owned()]
        );

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.7\n");
        let stream1 = b"BT (KEEP-PAGE-1) Tj ET";
        let stream2 = b"BT (DROP-PAGE-2) Tj ET";
        let objects: Vec<Vec<u8>> = vec![
            b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_vec(),
            b"2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 595 842] >>\nendobj\n"
                .to_vec(),
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>\nendobj\n".to_vec(),
            b"4 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>\nendobj\n".to_vec(),
            format!(
                "5 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n",
                stream1.len(),
                std::str::from_utf8(stream1).expect("ascii")
            )
            .into_bytes(),
            format!(
                "6 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n",
                stream2.len(),
                std::str::from_utf8(stream2).expect("ascii")
            )
            .into_bytes(),
            b"7 0 obj\n<< /Title (Sandbox Input) /Author (Stratomicon) >>\nendobj\n".to_vec(),
        ];
        let mut offsets = Vec::new();
        for object in objects {
            offsets.push(pdf.len());
            pdf.extend_from_slice(&object);
        }
        let xref_offset = pdf.len();
        pdf.extend_from_slice(b"xref\n0 8\n0000000000 65535 f \n");
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size 8 /Root 1 0 R /Info 7 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
            )
            .as_bytes(),
        );

        let inspected = engine
            .invoke_command(
                &key,
                &mut || Err(PluginError::WasmArtifactMissing),
                "inspect_pdf",
                &json!({}),
                &WasmFileInput::Bytes(Arc::from(pdf.as_slice())),
                &limits,
            )
            .expect("inspect_pdf under default limits");
        assert_eq!(inspected["isValidPdf"], json!(true));
        assert_eq!(inspected["pageCount"], json!(2));
        assert_eq!(inspected["pageCountExact"], json!(true));
        assert_eq!(inspected["canTransform"], json!(true));
        assert_eq!(inspected["info"]["title"], json!("Sandbox Input"));

        let plan = engine
            .invoke_command(
                &key,
                &mut || Err(PluginError::WasmArtifactMissing),
                "plan_pdf_transform",
                &json!({
                    "pages": [{ "page": 1, "rotateDelta": 90 }],
                    "metadata": { "mode": "set", "title": "Transformed Output", "author": "QA" }
                }),
                &WasmFileInput::Bytes(Arc::from(pdf.as_slice())),
                &limits,
            )
            .expect("plan_pdf_transform under default limits");
        let expected_len = usize::try_from(
            plan["outputByteLength"]
                .as_u64()
                .expect("outputByteLength u64"),
        )
        .expect("len fits usize");
        let mut assembled = Vec::with_capacity(expected_len);
        for part in plan["parts"].as_array().expect("parts array") {
            match part["t"].as_str().expect("part type") {
                "lit" => assembled.extend_from_slice(part["v"].as_str().expect("lit").as_bytes()),
                "hex" => {
                    let hex = part["v"].as_str().expect("hex");
                    for pair in hex.as_bytes().as_chunks::<2>().0 {
                        let byte_str = std::str::from_utf8(pair).expect("ascii hex");
                        assembled.push(u8::from_str_radix(byte_str, 16).expect("hex byte"));
                    }
                }
                "slice" => {
                    let offset = usize::try_from(part["o"].as_u64().expect("o")).expect("offset");
                    let length = usize::try_from(part["l"].as_u64().expect("l")).expect("length");
                    assembled.extend_from_slice(&pdf[offset..offset + length]);
                }
                other => unreachable!("unexpected plan part {other}"),
            }
        }
        assert_eq!(assembled.len(), expected_len);
        let assembled_text = String::from_utf8_lossy(&assembled);
        assert!(assembled_text.contains("KEEP-PAGE-1"));
        assert!(!assembled_text.contains("DROP-PAGE-2"));

        let reinspected = engine
            .invoke_command(
                &key,
                &mut || Err(PluginError::WasmArtifactMissing),
                "inspect_pdf",
                &json!({}),
                &WasmFileInput::Bytes(Arc::from(assembled.as_slice())),
                &limits,
            )
            .expect("re-inspect transformed PDF under default limits");
        assert_eq!(reinspected["isValidPdf"], json!(true));
        assert_eq!(reinspected["pageCount"], json!(1));
        assert_eq!(reinspected["pages"][0]["rotation"], json!(90));
        assert_eq!(reinspected["info"]["title"], json!("Transformed Output"));
        assert_eq!(reinspected["info"]["author"], json!("QA"));
    }

    #[test]
    fn scan_wasm_element_items_handles_all_segment_flags_and_enforces_exact_bounds() {
        // Real bundled Core plugin must pass cleanly within MAX_WASM_ELEMENT_ITEMS.
        let wasm_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
            .join("app-pdf")
            .join("pdf_toolkit.wasm");
        let pdf_bytes = fs::read(&wasm_path).expect("read bundled pdf_toolkit.wasm");
        let scanned_items =
            scan_wasm_element_items(&pdf_bytes).expect("pdf_toolkit.wasm pre-scan must succeed");
        assert!(
            scanned_items > 0 && scanned_items <= MAX_WASM_ELEMENT_ITEMS,
            "bundled pdf_toolkit.wasm element items ({scanned_items}) must be bounded"
        );

        // Exercise all 8 WASM element segment flag encodings (0..=7) in one module.
        let mut all_flags_section = vec![0x08];
        // flags=0: active, table 0, offset i32.const 0, 1 func index.
        all_flags_section.extend_from_slice(&[0x00, 0x41, 0x00, 0x0B, 0x01, 0x00]);
        // flags=1: passive, elemkind=0x00, 2 func indices.
        all_flags_section.extend_from_slice(&[0x01, 0x00, 0x02, 0x00, 0x00]);
        // flags=2: active, table 1, offset global.get 0, elemkind=0x00, 1 func index.
        all_flags_section.extend_from_slice(&[0x02, 0x01, 0x23, 0x00, 0x0B, 0x00, 0x01, 0x00]);
        // flags=3: declared, elemkind=0x00, 1 func index.
        all_flags_section.extend_from_slice(&[0x03, 0x00, 0x01, 0x00]);
        // flags=4: active, table 0, offset i32.const 0, 1 expr (ref.func 0).
        all_flags_section.extend_from_slice(&[0x04, 0x41, 0x00, 0x0B, 0x01, 0xD2, 0x00, 0x0B]);
        // flags=5: passive, reftype externref (0x6F), 1 expr (ref.null extern).
        all_flags_section.extend_from_slice(&[0x05, 0x6F, 0x01, 0xD0, 0x6F, 0x0B]);
        // flags=6: active, table 0, offset i32.const 0, reftype ref null func (0x63 0x70), 1 expr.
        all_flags_section.extend_from_slice(&[
            0x06, 0x00, 0x41, 0x00, 0x0B, 0x63, 0x70, 0x01, 0xD0, 0x70, 0x0B,
        ]);
        // flags=7: declared, reftype funcref (0x70), 1 expr (global.get 0).
        all_flags_section.extend_from_slice(&[0x07, 0x70, 0x01, 0x23, 0x00, 0x0B]);

        let mut all_flags_module = WASM_BINARY_HEADER.to_vec();
        push_wasm_section(
            &mut all_flags_module,
            WASM_ELEMENT_SECTION_ID,
            &all_flags_section,
        );
        assert_eq!(
            scan_wasm_element_items(&all_flags_module).expect("all 8 element flag forms must scan"),
            9
        );

        // Exact MAX_WASM_ELEMENT_ITEMS succeeds; MAX_WASM_ELEMENT_ITEMS + 1 fails before looping.
        let exact_count = u32::try_from(MAX_WASM_ELEMENT_ITEMS).expect("element cap fits u32");
        let mut exact_section = vec![0x01, 0x01, 0x00];
        push_uleb128(&mut exact_section, exact_count);
        exact_section.resize(exact_section.len() + MAX_WASM_ELEMENT_ITEMS, 0x00);
        let mut exact_module = WASM_BINARY_HEADER.to_vec();
        push_wasm_section(&mut exact_module, WASM_ELEMENT_SECTION_ID, &exact_section);
        assert_eq!(
            scan_wasm_element_items(&exact_module).expect("exact element cap must pass"),
            MAX_WASM_ELEMENT_ITEMS
        );

        let mut over_section = vec![0x01, 0x01, 0x00];
        push_uleb128(&mut over_section, exact_count + 1);
        over_section.resize(over_section.len() + MAX_WASM_ELEMENT_ITEMS + 1, 0x00);
        let mut over_module = WASM_BINARY_HEADER.to_vec();
        push_wasm_section(&mut over_module, WASM_ELEMENT_SECTION_ID, &over_section);
        assert!(matches!(
            scan_wasm_element_items(&over_module),
            Err(PluginError::WasmExecutionFailed { .. })
        ));

        // Segment count above MAX_WASM_ELEMENT_SEGMENTS fails immediately without looping.
        let mut too_many_segments = Vec::new();
        push_uleb128(
            &mut too_many_segments,
            u32::try_from(MAX_WASM_ELEMENT_SEGMENTS + 1).expect("segment cap fits u32"),
        );
        let mut too_many_segments_module = WASM_BINARY_HEADER.to_vec();
        push_wasm_section(
            &mut too_many_segments_module,
            WASM_ELEMENT_SECTION_ID,
            &too_many_segments,
        );
        assert!(matches!(
            scan_wasm_element_items(&too_many_segments_module),
            Err(PluginError::WasmExecutionFailed { .. })
        ));

        // Invalid magic, truncated section, and overlong 6-byte ULEB128 must all fail cleanly.
        assert!(scan_wasm_element_items(b"not-wasm").is_err());
        assert!(scan_wasm_element_items(&[
            0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00, 0x09, 0xFF
        ])
        .is_err());
        assert!(scan_wasm_element_items(&[
            0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00, 0x09, 0x80, 0x80, 0x80, 0x80, 0x80,
            0x00,
        ])
        .is_err());
    }

    #[test]
    fn read_packed_guest_output_rejects_out_of_bounds_one_page_guest_before_allocating() {
        let limits = WasmSandboxLimits::default();
        let claimed_length = u64::try_from(limits.max_output_bytes).expect("max_output fits u64");
        assert!(
            claimed_length > 65_536,
            "default max_output_bytes must exceed one 64 KiB WASM page"
        );

        let mut module = WASM_BINARY_HEADER.to_vec();
        // Type section: () -> i64.
        push_wasm_section(&mut module, 1, &[0x01, 0x60, 0x00, 0x01, 0x7E]);
        // Function section: 1 function of type 0.
        push_wasm_section(&mut module, 3, &[0x01, 0x00]);
        // Memory section: 1 page (64 KiB).
        push_wasm_section(&mut module, 5, &[0x01, 0x00, 0x01]);
        // Export section: memory and stratomicon_plugin_info.
        let mut export_section = vec![0x02];
        export_section.push(u8::try_from(GUEST_MEMORY_EXPORT.len()).expect("memory export len"));
        export_section.extend_from_slice(GUEST_MEMORY_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x02, 0x00]);
        export_section.push(u8::try_from(GUEST_PLUGIN_INFO_EXPORT.len()).expect("info export len"));
        export_section.extend_from_slice(GUEST_PLUGIN_INFO_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x00, 0x00]);
        push_wasm_section(&mut module, 7, &export_section);

        // Body returns (16 << 32) | limits.max_output_bytes against a 1-page memory.
        let packed_bits = (16_u64 << 32) | claimed_length;
        let mut body = vec![0x00, 0x42];
        push_i64_sleb128(&mut body, i64::from_ne_bytes(packed_bits.to_ne_bytes()));
        body.push(0x0B);
        let mut code_section = vec![0x01];
        push_uleb128(
            &mut code_section,
            u32::try_from(body.len()).expect("body len fits u32"),
        );
        code_section.extend_from_slice(&body);
        push_wasm_section(&mut module, 10, &code_section);

        let engine = WasmiEngine::new();
        let key = WasmModuleCacheKey::from_inline(Some("oob-output"), &module);
        let error = engine
            .plugin_info(&key, &mut || Ok(module.clone()), &limits)
            .expect_err("1-page guest claiming max_output_bytes must fail out of bounds");
        assert!(
            matches!(
                &error,
                PluginError::WasmExecutionFailed { reason }
                    if reason.contains("out of linear memory bounds")
            ),
            "expected out-of-bounds WasmExecutionFailed, got {error:?}"
        );
    }

    fn build_plugin_info_trap_wasm(body: &[u8]) -> Vec<u8> {
        let mut module = WASM_BINARY_HEADER.to_vec();
        // Type section: () -> i64.
        push_wasm_section(&mut module, 1, &[0x01, 0x60, 0x00, 0x01, 0x7E]);
        // Function section: 1 function of type 0.
        push_wasm_section(&mut module, 3, &[0x01, 0x00]);
        // Memory section: 1 page (64 KiB).
        push_wasm_section(&mut module, 5, &[0x01, 0x00, 0x01]);
        // Export section: memory + stratomicon_plugin_info.
        let mut export_section = vec![0x02];
        export_section.push(u8::try_from(GUEST_MEMORY_EXPORT.len()).expect("memory export len"));
        export_section.extend_from_slice(GUEST_MEMORY_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x02, 0x00]);
        export_section.push(u8::try_from(GUEST_PLUGIN_INFO_EXPORT.len()).expect("info export len"));
        export_section.extend_from_slice(GUEST_PLUGIN_INFO_EXPORT.as_bytes());
        export_section.extend_from_slice(&[0x00, 0x00]);
        push_wasm_section(&mut module, 7, &export_section);

        let mut code_section = vec![0x01];
        push_uleb128(
            &mut code_section,
            u32::try_from(body.len()).expect("body len fits u32"),
        );
        code_section.extend_from_slice(body);
        push_wasm_section(&mut module, 10, &code_section);
        module
    }

    #[test]
    fn wasmi_engine_single_flight_compiles_cold_module_once_across_concurrent_threads() {
        use std::sync::Barrier;
        use std::thread;
        use std::time::Duration;

        let engine = Arc::new(WasmiEngine::with_cache_capacity(4));
        let key = WasmModuleCacheKey::from_package("plug-sf", "digest-sf", "sf.wasm");
        let wasm_bytes = Arc::new(minimal_valid_wasm("single-flight-module"));
        let load_count = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(4));
        let max_bytes = WasmSandboxLimits::default().max_module_bytes;

        let mut handles = Vec::with_capacity(4);
        for _ in 0..4 {
            let engine_clone = Arc::clone(&engine);
            let key_clone = key.clone();
            let bytes_clone = Arc::clone(&wasm_bytes);
            let loads_clone = Arc::clone(&load_count);
            let barrier_clone = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                barrier_clone.wait();
                engine_clone
                    .compile_or_get_module(
                        &key_clone,
                        &mut || {
                            loads_clone.fetch_add(1, Ordering::SeqCst);
                            thread::sleep(Duration::from_millis(25));
                            Ok((*bytes_clone).clone())
                        },
                        max_bytes,
                    )
                    .expect("single-flight compile must succeed")
            }));
        }

        let entries: Vec<Arc<CompiledModuleEntry>> = handles
            .into_iter()
            .map(|handle| handle.join().expect("worker thread must not panic"))
            .collect();
        assert_eq!(
            load_count.load(Ordering::SeqCst),
            1,
            "concurrent cold misses for the same key must invoke loader and compile exactly once"
        );
        for entry in &entries[1..] {
            assert!(
                Arc::ptr_eq(&entries[0], entry),
                "all concurrent callers must receive the shared compiled module entry"
            );
        }
        assert_eq!(engine.cached_module_count(), 1);
    }

    #[test]
    fn map_wasmi_trap_differentiates_stack_memory_fuel_and_unreachable_traps() {
        let engine = WasmiEngine::new();
        let default_limits = WasmSandboxLimits::default();

        // 1. Unreachable instruction.
        let unreachable_wasm = build_plugin_info_trap_wasm(&[0x00, 0x00, 0x0B]);
        let unreachable_key =
            WasmModuleCacheKey::from_inline(Some("trap-unreach"), &unreachable_wasm);
        let unreachable_err = engine
            .plugin_info(
                &unreachable_key,
                &mut || Ok(unreachable_wasm.clone()),
                &default_limits,
            )
            .expect_err("unreachable must trap");
        assert!(
            matches!(
                &unreachable_err,
                PluginError::WasmExecutionFailed { reason } if reason.contains("unreachable")
            ),
            "expected unreachable trap classification, got {unreachable_err:?}"
        );

        // 2. Infinite recursion -> StackOverflow.
        let stack_wasm = build_plugin_info_trap_wasm(&[0x00, 0x10, 0x00, 0x0B]);
        let stack_key = WasmModuleCacheKey::from_inline(Some("trap-stack"), &stack_wasm);
        let stack_err = engine
            .plugin_info(&stack_key, &mut || Ok(stack_wasm.clone()), &default_limits)
            .expect_err("infinite recursion must trap with stack overflow");
        assert!(
            matches!(
                &stack_err,
                PluginError::WasmExecutionFailed { reason } if reason.contains("stack overflow")
            ),
            "expected stack overflow trap classification, got {stack_err:?}"
        );

        // 3. Infinite loop under tight fuel -> OutOfFuel.
        let fuel_wasm =
            build_plugin_info_trap_wasm(&[0x00, 0x03, 0x40, 0x0C, 0x00, 0x0B, 0x42, 0x00, 0x0B]);
        let fuel_key = WasmModuleCacheKey::from_inline(Some("trap-fuel"), &fuel_wasm);
        let tight_fuel = WasmSandboxLimits {
            max_fuel: 200,
            ..default_limits
        };
        let fuel_err = engine
            .plugin_info(&fuel_key, &mut || Ok(fuel_wasm.clone()), &tight_fuel)
            .expect_err("infinite loop must exhaust fuel");
        assert!(
            matches!(
                &fuel_err,
                PluginError::WasmExecutionFailed { reason } if reason.contains("fuel")
            ),
            "expected fuel trap classification, got {fuel_err:?}"
        );

        // 4. memory.grow beyond StoreLimits -> memory growth limit trap.
        let mut grow_body = vec![0x00, 0x41];
        push_i32_sleb128(&mut grow_body, 100);
        grow_body.extend_from_slice(&[0x40, 0x00, 0x1A, 0x42, 0x00, 0x0B]);
        let grow_wasm = build_plugin_info_trap_wasm(&grow_body);
        let grow_key = WasmModuleCacheKey::from_inline(Some("trap-grow"), &grow_wasm);
        let one_page_limits = WasmSandboxLimits {
            max_memory_bytes: 65_536,
            ..default_limits
        };
        let grow_err = engine
            .plugin_info(&grow_key, &mut || Ok(grow_wasm.clone()), &one_page_limits)
            .expect_err("memory.grow past max_memory_bytes must trap");
        assert!(
            matches!(
                &grow_err,
                PluginError::WasmExecutionFailed { reason }
                    if reason.contains("memory or table growth limit")
            ),
            "expected memory growth trap classification, got {grow_err:?}"
        );
    }

    #[test]
    fn invoke_command_with_metrics_reports_cache_hit_fuel_memory_and_io_counters() {
        let wasm_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
            .join("app-pdf")
            .join("pdf_toolkit.wasm");
        let wasm_bytes = fs::read(&wasm_path).expect("read bundled pdf_toolkit.wasm");
        let engine = WasmiEngine::new();
        let limits = WasmSandboxLimits::default();
        let key = WasmModuleCacheKey::from_package("app-pdf", "digest-metrics", "pdf_toolkit.wasm");
        let sample_pdf = b"%PDF-1.7\n1 0 obj << /Type /Page >> endobj\ntrailer << >>\n%%EOF\n";

        let (first_data, first_metrics) = engine
            .invoke_command_with_metrics(
                &key,
                &mut || Ok(wasm_bytes.clone()),
                "inspect_pdf",
                &json!({}),
                &WasmFileInput::Bytes(Arc::from(sample_pdf.as_slice())),
                &limits,
            )
            .expect("first metrics invocation must succeed");
        assert_eq!(first_data["isValidPdf"], json!(true));
        assert!(!first_metrics.cache_hit);
        assert!(first_metrics.fuel_consumed > 0);
        assert!(first_metrics.input_bytes > 0);
        assert!(first_metrics.output_bytes > 0);
        assert!(first_metrics.file_bytes_read > 0);
        assert!(first_metrics.peak_linear_memory_bytes >= 65_536);

        let (second_data, second_metrics) = engine
            .invoke_command_with_metrics(
                &key,
                &mut || Err(PluginError::WasmArtifactMissing),
                "inspect_pdf",
                &json!({}),
                &WasmFileInput::Bytes(Arc::from(sample_pdf.as_slice())),
                &limits,
            )
            .expect("second metrics invocation must hit cache");
        assert_eq!(second_data, first_data);
        assert!(second_metrics.cache_hit);
        assert_eq!(second_metrics.output_bytes, first_metrics.output_bytes);
    }
}
