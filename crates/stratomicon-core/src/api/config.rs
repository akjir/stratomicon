// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Configuration persistence, option queries, and plugin config mediation on [`CoreApi`].

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_plugin::{PluginPermission, PluginRegistry};

use crate::api::{CoreApi, LOGS_SUBDIRECTORY};
use crate::config::{ConfigScope, ConfigSnapshot, ConfigValue};
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::inline;

impl CoreApi {
    /// Attaches an on-disk `config.nom` path, loading existing options or writing built-in defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid or loading/persisting `config.nom` fails.
    pub fn configure_config_path(&mut self, path: &Path) -> Result<ConfigSnapshot, CoreError> {
        let snapshot = self.config.configure_path(path)?;
        if !self.has_explicit_log_directory {
            if let Some(parent) = path.parent() {
                self.logger
                    .configure_directory(&parent.join(LOGS_SUBDIRECTORY));
            }
        }
        self.sync_logger_from_config();
        if self.sync_plugins_policy_from_config() {
            self.sync_active_rulesets_from_plugins();
            self.emit_event(CoreEvent::PluginsChanged);
        }
        Ok(snapshot)
    }

    /// Returns the complete active configuration snapshot and canonical `config.nom` text.
    #[must_use]
    pub fn get_config(&self) -> ConfigSnapshot {
        self.config.snapshot()
    }

    /// Reads one typed configuration option from `scope`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails identifier validation.
    pub fn get_config_option(
        &self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, CoreError> {
        scope.validate()?;
        if !inline::is_valid_identifier(key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        Ok(self.config.document().get(scope, key).cloned())
    }

    /// Reads one configuration option on behalf of `plugin_id` after enforcing `config:read`
    /// and least-privilege scope rules (`STRAT-CONFIG-010`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:read`, targets a forbidden
    /// scope, or inputs are invalid.
    pub fn plugin_get_config_option(
        &self,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::ConfigRead)?;
        ensure_readable_plugin_config_scope(&self.plugins, plugin_id, scope)?;
        self.get_config_option(scope, key)
    }

    /// Reads all options in `scope` on behalf of `plugin_id` after enforcing `config:read`
    /// and least-privilege scope rules (`STRAT-CONFIG-010`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:read`, targets a forbidden
    /// scope, or `scope` is invalid.
    pub fn plugin_get_config_section(
        &self,
        plugin_id: &str,
        scope: &ConfigScope,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::ConfigRead)?;
        ensure_readable_plugin_config_scope(&self.plugins, plugin_id, scope)?;
        Ok(self.config.document().get_section(scope))
    }

    /// Removes one option inside `plugin_id`'s writable config scope after enforcing `config:write`.
    ///
    /// External plugins may write only to `ConfigScope::Plugin(plugin_id)`. Verified Core plugins
    /// may also write to their explicitly owned module section (`app-base` -> `editor`, `app-log` -> `logging`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:write`, targets a forbidden scope,
    /// or disk persistence fails.
    pub fn plugin_remove_config_option(
        &mut self,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::ConfigWrite)?;
        ensure_writable_plugin_config_scope(&self.plugins, plugin_id, scope)?;
        let _ = self.config.remove_option(scope, key)?;
        if matches!(scope, ConfigScope::Module(name) if name == "logging") {
            self.sync_logger_from_config();
        }
        self.emit_event(CoreEvent::ConfigChanged {
            keys: vec![key.to_owned()],
            scope: scope.clone(),
        });
        Ok(self.config.document().get_section(scope))
    }

    /// Sets one option inside `plugin_id`'s writable config scope after enforcing `config:write`.
    ///
    /// External plugins may write only to `ConfigScope::Plugin(plugin_id)`. Verified Core plugins
    /// may also write to their explicitly owned module section (`app-base` -> `editor`, `app-log` -> `logging`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:write`, targets a forbidden scope,
    /// violates bounds, or disk persistence fails.
    pub fn plugin_set_config_option(
        &mut self,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::ConfigWrite)?;
        ensure_writable_plugin_config_scope(&self.plugins, plugin_id, scope)?;
        let enforce_external_quota = !self.plugins.is_core_plugin(plugin_id);
        let _ = self
            .config
            .set_option_with_quota(scope, key, value, enforce_external_quota)?;
        if matches!(scope, ConfigScope::Module(name) if name == "logging") {
            self.sync_logger_from_config();
        }
        self.emit_event(CoreEvent::ConfigChanged {
            keys: vec![key.to_owned()],
            scope: scope.clone(),
        });
        Ok(self.config.document().get_section(scope))
    }

    /// Removes one configuration option from `scope` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` is invalid or persistence fails.
    pub fn remove_config_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<ConfigSnapshot, CoreError> {
        let snapshot = self.config.remove_option(scope, key)?;
        self.sync_logger_from_config();
        let plugins_changed = self.sync_plugins_policy_from_config();
        self.emit_event(CoreEvent::ConfigChanged {
            keys: vec![key.to_owned()],
            scope: scope.clone(),
        });
        if plugins_changed {
            self.sync_active_rulesets_from_plugins();
            self.emit_event(CoreEvent::PluginsChanged);
        }
        Ok(snapshot)
    }

    /// Parses and atomically persists raw `config.nom` text while preserving missing defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on syntax, validation, bound, or persistence failures.
    pub fn save_raw_config_nom(&mut self, raw_source: &str) -> Result<ConfigSnapshot, CoreError> {
        let snapshot = self.config.save_raw_nom(raw_source)?;
        self.sync_logger_from_config();
        let plugins_changed = self.sync_plugins_policy_from_config();
        self.emit_event(CoreEvent::ConfigChanged {
            keys: Vec::new(),
            scope: ConfigScope::Module("global".to_owned()),
        });
        if plugins_changed {
            self.sync_active_rulesets_from_plugins();
            self.emit_event(CoreEvent::PluginsChanged);
        }
        Ok(snapshot)
    }

    /// Sets one typed configuration option inside `scope` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when identifiers, value bounds, or disk persistence fail.
    pub fn set_config_option(
        &mut self,
        scope: ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<ConfigSnapshot, CoreError> {
        let snapshot = self.config.set_option(&scope, key, value)?;
        self.sync_logger_from_config();
        let plugins_changed = self.sync_plugins_policy_from_config();
        self.emit_event(CoreEvent::ConfigChanged {
            keys: vec![key.to_owned()],
            scope,
        });
        if plugins_changed {
            self.sync_active_rulesets_from_plugins();
            self.emit_event(CoreEvent::PluginsChanged);
        }
        Ok(snapshot)
    }
}

/// Converts a scoped option map into a JSON object map.
pub(super) fn config_section_to_json(
    options: &BTreeMap<String, ConfigValue>,
) -> JsonMap<String, JsonValue> {
    let mut map = JsonMap::with_capacity(options.len());
    for (key, value) in options {
        map.insert(key.clone(), config_value_to_json(value));
    }
    map
}

/// Parses a JSON scalar or string-array value into a [`ConfigValue`].
pub(super) fn config_value_from_json(value: &JsonValue) -> Result<ConfigValue, CoreError> {
    match value {
        JsonValue::Bool(flag) => Ok(ConfigValue::Bool(*flag)),
        JsonValue::Number(number) => number
            .as_i64()
            .map(ConfigValue::Integer)
            .ok_or(CoreError::ConfigInvalidValue { line: 1 }),
        JsonValue::String(text) => Ok(ConfigValue::String(text.clone())),
        JsonValue::Array(items) => {
            let mut strings = Vec::with_capacity(items.len());
            for item in items {
                let text = item
                    .as_str()
                    .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
                strings.push(text.to_owned());
            }
            Ok(ConfigValue::StringList(strings))
        }
        JsonValue::Null | JsonValue::Object(_) => Err(CoreError::ConfigInvalidValue { line: 1 }),
    }
}

/// Converts a [`ConfigValue`] into its canonical JSON representation.
fn config_value_to_json(value: &ConfigValue) -> JsonValue {
    match value {
        ConfigValue::Bool(flag) => JsonValue::Bool(*flag),
        ConfigValue::Integer(number) => JsonValue::from(*number),
        ConfigValue::String(text) => JsonValue::String(text.clone()),
        ConfigValue::StringList(items) => JsonValue::Array(
            items
                .iter()
                .map(|item| JsonValue::String(item.clone()))
                .collect(),
        ),
    }
}

/// Verifies that a plugin config read complies with least-privilege rules (`STRAT-CONFIG-010`).
///
/// External plugins may read only their own `ConfigScope::Plugin(plugin_id)` and the safe public
/// host sections (`global`, `editor`). Verified Core plugins may read Core module sections and
/// their own plugin scope.
fn ensure_readable_plugin_config_scope(
    plugins: &PluginRegistry,
    plugin_id: &str,
    scope: &ConfigScope,
) -> Result<(), CoreError> {
    scope.validate()?;
    match scope {
        ConfigScope::Plugin(target_id) if target_id == plugin_id => Ok(()),
        ConfigScope::Module(_) if plugins.is_core_plugin(plugin_id) => Ok(()),
        ConfigScope::Module(module_name) if matches!(module_name.as_str(), "global" | "editor") => {
            Ok(())
        }
        ConfigScope::Module(_) | ConfigScope::Plugin(_) => Err(CoreError::ConfigScopeForbidden),
    }
}

/// Verifies that a plugin config write targets either its own `ConfigScope::Plugin(plugin_id)`
/// or an explicitly authorized first-party Core UI settings module owned by that Core plugin.
fn ensure_writable_plugin_config_scope(
    plugins: &PluginRegistry,
    plugin_id: &str,
    scope: &ConfigScope,
) -> Result<(), CoreError> {
    scope.validate()?;
    match scope {
        ConfigScope::Plugin(target_id) if target_id == plugin_id => Ok(()),
        ConfigScope::Module(module_name)
            if plugins.is_core_plugin(plugin_id)
                && matches!(
                    (plugin_id, module_name.as_str()),
                    ("app-base", "editor") | ("app-log", "logging")
                ) =>
        {
            Ok(())
        }
        ConfigScope::Module(_) | ConfigScope::Plugin(_) => Err(CoreError::ConfigScopeForbidden),
    }
}
