// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure-Rust `wasmi` interpreter [`WasmEngine`] with cached sandbox [`Linker`], generation-tracked
//! LRU module cache, deterministic fuel metering, and strict linear-memory bounds.

use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::{Mutex, PoisonError};

use serde_json::Value as JsonValue;
use wasmi::errors::ErrorKind;
use wasmi::{
    Config, Engine, Instance, Linker, Memory, Module, Store, StoreLimitsBuilder, TrapCode,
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
use crate::wasm_runtime::cache::LruModuleCache;
use crate::wasm_runtime::host_fs::{self, OpenedScopedFile, SandboxStoreState};

/// Pure-Rust interpreter-based [`WasmEngine`] powered by `wasmi` with a bounded LRU module cache
/// and a single cached immutable sandbox [`Linker`].
pub struct WasmiEngine {
    engine: Engine,
    linker: Option<Linker<SandboxStoreState>>,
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
        let mut configuration = Config::default();
        configuration.consume_fuel(true);
        let engine = Engine::new(&configuration);
        let linker = host_fs::build_sandbox_linker(&engine).ok();
        Self {
            engine,
            linker,
            module_cache: Mutex::new(LruModuleCache::new(max_cached_modules)),
        }
    }

    /// Returns a cached compiled [`Module`] on hit after checking `raw_module_len <= max_module_bytes`
    /// without calling `load_module_bytes`, or loads, validates, compiles, and inserts into the LRU
    /// cache on miss when no eviction/clear occurred while compiling.
    fn compile_or_get_module(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        max_module_bytes: usize,
    ) -> Result<Module, PluginError> {
        let observed_generation = {
            let mut cache = self
                .module_cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(hit_result) = cache.get_within_limit(cache_key, max_module_bytes) {
                return hit_result;
            }
            cache.generation()
        };

        let module_bytes = load_module_bytes()?;
        let raw_module_len = module_bytes.len();
        if raw_module_len > max_module_bytes {
            return Err(PluginError::WasmModuleTooLarge {
                length: raw_module_len,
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
        if cache.generation() == observed_generation {
            cache.insert(cache_key.clone(), compiled.clone(), raw_module_len);
        }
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

    /// Instantiates a fresh isolated sandbox store with fuel metering, memory caps, and the
    /// cached immutable `stratomicon_host` file-slicing linker.
    fn instantiate_sandboxed_module(
        &self,
        cache_key: &WasmModuleCacheKey,
        load_module_bytes: WasmModuleLoader<'_>,
        file_input: &WasmFileInput,
        limits: &WasmSandboxLimits,
    ) -> Result<(Store<SandboxStoreState>, Instance, Memory), PluginError> {
        let linker = self
            .linker
            .as_ref()
            .ok_or_else(|| PluginError::WasmExecutionFailed {
                reason: "sandbox host linker initialization failed".into(),
            })?;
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

impl Debug for WasmiEngine {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("WasmiEngine")
            .field("engine", &self.engine)
            .field("linker_ready", &self.linker.is_some())
            .field("module_cache", &self.module_cache)
            .finish()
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
                abi::sanitize_guest_error,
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

/// Converts a `wasmi` trap or instantiation error into a sanitized [`PluginError`].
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

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::sync::Arc;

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
}
