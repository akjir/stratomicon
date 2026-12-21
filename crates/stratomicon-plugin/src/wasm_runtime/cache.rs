// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded generation-tracked LRU cache for compiled `wasmi` modules.

use std::collections::BTreeMap;

use wasmi::Module;

use crate::error::PluginError;
use crate::wasm_runtime::abi::WasmModuleCacheKey;

/// Bounded `std`-only LRU cache storing compiled `wasmi` modules keyed by package metadata or digest.
#[derive(Debug)]
pub(crate) struct LruModuleCache {
    access_counter: u64,
    entries: BTreeMap<WasmModuleCacheKey, CachedWasmModule>,
    generation: u64,
    max_entries: usize,
}

impl LruModuleCache {
    /// Creates an empty LRU cache bounded to `max_entries`.
    pub(crate) const fn new(max_entries: usize) -> Self {
        Self {
            access_counter: 0,
            entries: BTreeMap::new(),
            generation: 0,
            max_entries,
        }
    }

    /// Removes all cached entries and advances the eviction generation counter.
    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.generation = self.generation.wrapping_add(1);
    }

    /// Evicts all entries whose cache key belongs to `plugin_id` and advances the eviction generation.
    pub(crate) fn evict_plugin(&mut self, plugin_id: &str) {
        self.entries
            .retain(|key, _| key.plugin_id() != Some(plugin_id));
        self.generation = self.generation.wrapping_add(1);
    }

    /// Returns the monotonic generation counter incremented on every eviction or cache clear.
    #[must_use]
    pub(crate) const fn generation(&self) -> u64 {
        self.generation
    }

    /// Looks up `key`, enforcing `raw_module_len <= max_module_bytes` and refreshing LRU recency on hit.
    pub(crate) fn get_within_limit(
        &mut self,
        key: &WasmModuleCacheKey,
        max_module_bytes: usize,
    ) -> Option<Result<Module, PluginError>> {
        let entry = self.entries.get_mut(key)?;
        if entry.raw_module_len > max_module_bytes {
            return Some(Err(PluginError::WasmModuleTooLarge {
                length: entry.raw_module_len,
                max_length: max_module_bytes,
            }));
        }
        self.access_counter = self.access_counter.saturating_add(1);
        entry.last_used = self.access_counter;
        Some(Ok(entry.module.clone()))
    }

    /// Inserts `module` and its validated `raw_module_len` under `key`, evicting the LRU entry when full.
    pub(crate) fn insert(
        &mut self,
        key: WasmModuleCacheKey,
        module: Module,
        raw_module_len: usize,
    ) {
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
                raw_module_len,
            },
        );
    }

    /// Returns the active number of cached compiled modules.
    pub(crate) fn len(&self) -> usize {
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

/// Single compiled module entry paired with its monotonic LRU access tick and raw binary size.
#[derive(Debug)]
struct CachedWasmModule {
    last_used: u64,
    module: Module,
    raw_module_len: usize,
}
