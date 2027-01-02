// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Sandboxed WebAssembly runtime abstraction and Host-Guest ABI `v2`.
//!
//! All WASM execution is encapsulated behind [`WasmEngine`]. The default [`WasmiEngine`] uses the
//! pure-Rust `wasmi` interpreter (portable to Windows, Linux, and Android without JIT), a bounded
//! generation-tracked LRU compiled-module cache, fuel metering, strict linear-memory bounds, and
//! invocation-scoped read-only file slicing via `stratomicon_host::{file_size, read_file_slice}`.

mod abi;
#[cfg(feature = "wasm-runtime")]
mod cache;
#[cfg(feature = "wasm-runtime")]
mod host_fs;
mod png_encode;
#[cfg(feature = "wasm-runtime")]
mod wasmi_engine;

use std::sync::Arc;

pub use self::abi::{
    NoopWasmEngine, WasmEngine, WasmFileInput, WasmInvocationRequest, WasmInvocationResponse,
    WasmModuleCacheKey, WasmModuleLoader, WasmPluginInfo, DEFAULT_MAX_CACHED_WASM_MODULES,
    HOST_FILE_SIZE_IMPORT, HOST_IMPORT_MODULE, HOST_READ_FILE_SLICE_IMPORT,
    MAX_WASM_FILE_SLICE_BYTES, WASM_ABI_VERSION,
};
pub use self::png_encode::encode_rgba_to_png;
#[cfg(feature = "wasm-runtime")]
pub use self::wasmi_engine::{WasmExecutionMetrics, WasmiEngine};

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
