// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed model and invariant validation for Stratomicon's machine-readable API contract
//! (`docs/contracts/api-contract.json`).
//!
//! The contract serves as the single authoritative source of truth for public commands,
//! DTO references, optimistic concurrency policies, structured error codes, and explicit
//! opt-in transport exposure across Tauri IPC, HTTP REST, MCP `2026-07-28`, and the
//! vanilla frontend transport layer.

use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use serde::{Deserialize, Serialize};

/// Authoritative machine-readable API contract JSON embedded from `docs/contracts/api-contract.json`.
pub const API_CONTRACT_JSON: &str = include_str!("../../../docs/contracts/api-contract.json");

/// Logical API domain category for a public Stratomicon command.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiCategory {
    /// Batch mutation change-group lifecycle, preview, and cooperative cancellation commands.
    ChangeGroups,
    /// Runtime diagnostics and `CoreBridge` lock telemetry commands.
    Diagnostics,
    /// Entity-blind `.nom` CRUD, schema introspection, and raw validation commands.
    Entities,
    /// Vault non-`.nom` and generic file operations, file handlers, and sync rules.
    Files,
    /// Vault folder lifecycle operations.
    Folders,
    /// Local device-only document version history inspection, restore, and purge commands.
    History,
    /// Disposable `SQLite` index health, repair, and rebuild commands.
    Index,
    /// Diagnostic logging read, write, and clear commands.
    Logging,
    /// Native OS pickers, clipboard, and external file/explorer handoff commands.
    Platform,
    /// Plugin discovery, policy, trust approval, and WASM execution commands.
    Plugins,
    /// Unified three-tier domain-scoped settings read and write commands.
    Settings,
    /// Persistent multi-device synchronization conflict inspection and resolution commands.
    Sync,
    /// Desktop-only `context.systemFs` OS filesystem and process launch commands.
    SystemFs,
    /// Vault lifecycle, registry, runtime status, memory trimming, and server control commands.
    Vault,
    /// Desktop window chrome and frame control commands.
    Window,
    /// Disposable per-vault workspace and plugin session state commands.
    Workspace,
}

/// Top-level machine-readable Stratomicon API contract manifest (`docs/contracts/api-contract.json`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiContract {
    /// Non-RPC auxiliary HTTP/streaming/protocol endpoints (`/health`, `/api/events`, raw assets, `/mcp`).
    pub auxiliary_endpoints: Vec<AuxiliaryEndpointContract>,
    /// Complete lexicographically sorted catalog of public RPC commands.
    pub commands: Vec<ApiCommandContract>,
    /// Semantic contract version aligned with Category 2 governance (for example `"0.3.0"`).
    pub contract_version: String,
    /// Complete catalog of structured wire error codes across core, plugin, protocol, server, and app layers.
    pub error_codes: Vec<ApiErrorCodeContract>,
    /// Normative Model Context Protocol version implemented by `stratomicon-server`.
    pub mcp_protocol_version: String,
    /// Version of this JSON contract schema itself.
    pub schema_version: String,
}

impl ApiContract {
    /// Finds a command definition by its canonical `snake_case` identifier.
    #[must_use]
    pub fn find_command(&self, command_id: &str) -> Option<&ApiCommandContract> {
        self.commands
            .iter()
            .find(|command| command.id == command_id)
    }

    /// Iterates over all commands explicitly opted into HTTP exposure (`transports.http.enabled == true`).
    pub fn http_commands(&self) -> impl Iterator<Item = &ApiCommandContract> {
        self.commands
            .iter()
            .filter(|command| command.transports.http.enabled)
    }

    /// Iterates over all commands explicitly opted into MCP exposure (`transports.mcp.enabled == true`).
    pub fn mcp_commands(&self) -> impl Iterator<Item = &ApiCommandContract> {
        self.commands
            .iter()
            .filter(|command| command.transports.mcp.enabled)
    }

    /// Iterates over all commands explicitly opted into Tauri IPC exposure (`transports.tauri.enabled == true`).
    pub fn tauri_commands(&self) -> impl Iterator<Item = &ApiCommandContract> {
        self.commands
            .iter()
            .filter(|command| command.transports.tauri.enabled)
    }

    /// Validates internal structural, uniqueness, sorting, opt-in, and error-reference invariants.
    ///
    /// # Errors
    ///
    /// Returns a list of diagnostic error strings when any contract invariant is violated.
    pub fn validate_invariants(&self) -> Result<(), Vec<String>> {
        let mut errors = Vec::new();
        let known_error_codes = validate_error_codes(&self.error_codes, &mut errors);
        validate_commands(&self.commands, &known_error_codes, &mut errors);
        validate_auxiliary_endpoints(&self.auxiliary_endpoints, &mut errors);
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors)
        }
    }
}

/// Error returned when loading or parsing the embedded API contract fails.
#[derive(Debug)]
pub struct ApiContractError {
    source: serde_json::Error,
}

impl Display for ApiContractError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        write!(
            formatter,
            "Failed to parse machine-readable API contract: {}",
            self.source
        )
    }
}

impl Error for ApiContractError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(&self.source)
    }
}

impl From<serde_json::Error> for ApiContractError {
    fn from(source: serde_json::Error) -> Self {
        Self { source }
    }
}

/// Complete contract entry for one public Stratomicon RPC command.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiCommandContract {
    /// Logical domain category.
    pub category: ApiCategory,
    /// Mapping onto `CoreBridge` in `stratomicon-protocol` when backed by shared core logic.
    pub core_bridge: CoreBridgeContract,
    /// Structured wire error codes this command may return.
    pub error_codes: Vec<String>,
    /// Vanilla frontend transport adapter and TypeScript declaration binding.
    pub frontend: FrontendTransportContract,
    /// Canonical `snake_case` command identifier.
    pub id: String,
    /// True when the command mutates vault files, index, config, logs, workspace state, or host state.
    pub mutating: bool,
    /// Optimistic concurrency control (`expectedRevision`) requirement for this command.
    pub occ_policy: OccPolicy,
    /// Request DTO or structured parameter signature reference.
    pub request_type: String,
    /// Response DTO or primitive return type reference.
    pub response_type: String,
    /// Concise classification of the command's security and exposure boundary.
    pub security_boundary: String,
    /// Explicit per-transport opt-in matrix (`tauri`, `http`, `mcp`).
    pub transports: ApiTransportsContract,
}

/// Structured wire error code metadata entry.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiErrorCodeContract {
    /// Stable `snake_case` wire error code.
    pub code: String,
    /// Concise factual description of the failure condition.
    pub description: String,
    /// Semantic HTTP status code when emitted by `stratomicon-server`, or `None` for Tauri-only codes.
    pub http_status: Option<u16>,
    /// Originating workspace layer (`core`, `nom_base`, `plugin`, `protocol`, `server`, `app`).
    pub source: String,
}

/// Explicit opt-in transport matrix for a single command.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiTransportsContract {
    /// Explicit HTTP REST opt-in binding (`stratomicon-server`).
    pub http: HttpTransportContract,
    /// Explicit MCP `2026-07-28` tool opt-in binding (`stratomicon-server`).
    pub mcp: McpTransportContract,
    /// Explicit Tauri v2 IPC opt-in binding (`stratomicon-app`).
    pub tauri: TauriTransportContract,
}

/// Non-RPC auxiliary endpoint entry (liveness, SSE event stream, raw binary assets, MCP endpoint).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuxiliaryEndpointContract {
    /// Concise factual description of the auxiliary endpoint.
    pub description: String,
    /// Optional frontend adapter method binding (for example `"subscribeEvents"`).
    pub frontend_method: Option<String>,
    /// HTTP method (`"GET"` or `"POST"`).
    pub http_method: String,
    /// Exact `axum` route pattern (for example `"/api/events"` or `"/api/files/raw/{*relative_path}"`).
    pub http_path: String,
    /// Canonical `snake_case` endpoint identifier.
    pub id: String,
    /// Optional Tauri transport binding description (for example `"stratomicon-plugin://vault/*"`).
    pub tauri_binding: Option<String>,
}

/// `CoreBridge` method binding metadata for a command.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreBridgeContract {
    /// True when the command delegates to a `CoreBridge` method in `stratomicon-protocol`.
    pub exposed: bool,
    /// Exact `CoreBridge` method name when `exposed` is true.
    pub method: Option<String>,
}

/// Frontend transport adapter and `.d.ts` binding metadata for a command.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendTransportContract {
    /// Exact `camelCase` method name on `StratomiconTransport` (`types/frontend/runtime_transport.d.ts`).
    pub method: String,
    /// True when registered in `SHARED_RPC_SPECS` (`frontend/transport/shared.js`).
    pub shared_rpc: bool,
    /// True when routable via plugin-safe `transport.call(command, args)` (`frontend/transport/errors.js`).
    pub transport_call: bool,
}

/// Explicit HTTP REST opt-in contract for a command.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpTransportContract {
    /// True only when the command is explicitly exposed on the `axum` HTTP router.
    pub enabled: bool,
    /// HTTP method (`"GET"` or `"POST"`) when `enabled` is true.
    pub method: Option<String>,
    /// Exact `axum` route path (for example `"/api/entities/save"`) when `enabled` is true.
    pub path: Option<String>,
    /// Optional flag indicating multiple logical commands share one HTTP route (for example sync rules).
    #[serde(default)]
    pub shared_route: bool,
}

/// Explicit MCP `2026-07-28` tool opt-in contract for a command.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTransportContract {
    /// True only when the command is explicitly approved and exposed as an MCP tool.
    pub enabled: bool,
    /// Required top-level JSON Schema argument names when `enabled` is true.
    #[serde(default)]
    pub required_args: Vec<String>,
    /// Exact MCP tool name when `enabled` is true.
    pub tool_name: Option<String>,
    /// True when the MCP tool accepts strictly zero arguments (`additionalProperties: false`).
    #[serde(default)]
    pub zero_params: bool,
}

/// Optimistic concurrency control (`expectedRevision`) requirement for a command.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OccPolicy {
    /// Command does not accept or verify `expectedRevision`.
    None,
    /// Command accepts an optional `expectedRevision` and verifies it strictly when supplied.
    Optional,
    /// Command requires a valid canonical `expectedRevision` (`sha256:<64-lowercase-hex>`).
    Required,
}

/// Explicit Tauri v2 IPC opt-in contract for a command.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriTransportContract {
    /// Exact `#[tauri::command]` function name when `enabled` is true.
    pub command: Option<String>,
    /// True only when the command is exposed over Tauri v2 IPC.
    pub enabled: bool,
}

/// Parses and returns the embedded machine-readable Stratomicon API contract.
///
/// # Errors
///
/// Returns [`ApiContractError`] if `docs/contracts/api-contract.json` cannot be decoded.
pub fn load_api_contract() -> Result<ApiContract, ApiContractError> {
    serde_json::from_str(API_CONTRACT_JSON).map_err(ApiContractError::from)
}

/// Validates auxiliary endpoints for uniqueness, sorting, and route formatting.
fn validate_auxiliary_endpoints(endpoints: &[AuxiliaryEndpointContract], errors: &mut Vec<String>) {
    let mut seen_ids = BTreeSet::new();
    let mut previous_id: Option<&str> = None;
    for endpoint in endpoints {
        if !seen_ids.insert(endpoint.id.as_str()) {
            errors.push(format!("duplicate auxiliary endpoint id `{}`", endpoint.id));
        }
        if let Some(prev) = previous_id {
            if endpoint.id.as_str() < prev {
                errors.push(format!(
                    "auxiliaryEndpoints must be sorted by id (`{}` follows `{prev}`)",
                    endpoint.id
                ));
            }
        }
        previous_id = Some(endpoint.id.as_str());
        if endpoint.http_method != "GET" && endpoint.http_method != "POST" {
            errors.push(format!(
                "auxiliary endpoint `{}` has unsupported HTTP method `{}`",
                endpoint.id, endpoint.http_method
            ));
        }
        if !endpoint.http_path.starts_with('/') {
            errors.push(format!(
                "auxiliary endpoint `{}` HTTP path must start with `/`",
                endpoint.id
            ));
        }
    }
}

/// Validates command sorting, uniqueness, opt-in consistency, OCC error codes, and route sharing.
fn validate_commands(
    commands: &[ApiCommandContract],
    known_error_codes: &BTreeSet<&str>,
    errors: &mut Vec<String>,
) {
    let mut seen_ids = BTreeSet::new();
    let mut seen_tauri = BTreeSet::new();
    let mut seen_mcp = BTreeSet::new();
    let mut seen_frontend_methods = BTreeSet::new();
    let mut http_routes: BTreeMap<(&str, &str), Vec<&ApiCommandContract>> = BTreeMap::new();
    let mut previous_id: Option<&str> = None;

    for command in commands {
        if !seen_ids.insert(command.id.as_str()) {
            errors.push(format!("duplicate command id `{}`", command.id));
        }
        if let Some(prev) = previous_id {
            if command.id.as_str() < prev {
                errors.push(format!(
                    "commands must be sorted by id (`{}` follows `{prev}`)",
                    command.id
                ));
            }
        }
        previous_id = Some(command.id.as_str());

        if !seen_frontend_methods.insert(command.frontend.method.as_str()) {
            errors.push(format!(
                "duplicate frontend method `{}` on command `{}`",
                command.frontend.method, command.id
            ));
        }
        validate_single_command_transports(
            command,
            &mut seen_tauri,
            &mut seen_mcp,
            &mut http_routes,
            errors,
        );
        validate_single_command_errors_and_occ(command, known_error_codes, errors);
    }

    for ((method, path), bound_commands) in http_routes {
        if bound_commands.len() > 1
            && !bound_commands
                .iter()
                .all(|cmd| cmd.transports.http.shared_route)
        {
            let ids: Vec<&str> = bound_commands.iter().map(|cmd| cmd.id.as_str()).collect();
            errors.push(format!(
                "duplicate HTTP route `{method} {path}` across {ids:?} without sharedRoute=true"
            ));
        }
    }
}

/// Validates error-code catalog uniqueness, sorting, and layer tags.
fn validate_error_codes<'a>(
    error_codes: &'a [ApiErrorCodeContract],
    errors: &mut Vec<String>,
) -> BTreeSet<&'a str> {
    let valid_sources = ["app", "core", "nom_base", "plugin", "protocol", "server"];
    let mut seen = BTreeSet::new();
    let mut previous_code: Option<&str> = None;
    for entry in error_codes {
        if !seen.insert(entry.code.as_str()) {
            errors.push(format!("duplicate error code `{}`", entry.code));
        }
        if let Some(prev) = previous_code {
            if entry.code.as_str() < prev {
                errors.push(format!(
                    "errorCodes must be sorted by code (`{}` follows `{prev}`)",
                    entry.code
                ));
            }
        }
        previous_code = Some(entry.code.as_str());
        if !valid_sources.contains(&entry.source.as_str()) {
            errors.push(format!(
                "error code `{}` has unknown source `{}`",
                entry.code, entry.source
            ));
        }
    }
    seen
}

/// Validates one command's error-code references and OCC policy alignment.
fn validate_single_command_errors_and_occ(
    command: &ApiCommandContract,
    known_error_codes: &BTreeSet<&str>,
    errors: &mut Vec<String>,
) {
    for code in &command.error_codes {
        if !known_error_codes.contains(code.as_str()) {
            errors.push(format!(
                "command `{}` references undeclared error code `{code}`",
                command.id
            ));
        }
    }
    if command.occ_policy != OccPolicy::None {
        for required_code in ["invalid_revision", "revision_conflict"] {
            if !command.error_codes.iter().any(|code| code == required_code) {
                errors.push(format!(
                    "command `{}` with occPolicy {:?} must declare `{required_code}` in errorCodes",
                    command.id, command.occ_policy
                ));
            }
        }
    }
    if command.occ_policy == OccPolicy::Required
        && command.transports.mcp.enabled
        && !command
            .transports
            .mcp
            .required_args
            .iter()
            .any(|arg| arg == "expectedRevision")
    {
        errors.push(format!(
            "MCP command `{}` with occPolicy=required must list `expectedRevision` in mcp.requiredArgs",
            command.id
        ));
    }
}

/// Validates one command's explicit opt-in transport fields and `CoreBridge` linkage.
fn validate_single_command_transports<'a>(
    command: &'a ApiCommandContract,
    seen_tauri: &mut BTreeSet<&'a str>,
    seen_mcp: &mut BTreeSet<&'a str>,
    http_routes: &mut BTreeMap<(&'a str, &'a str), Vec<&'a ApiCommandContract>>,
    errors: &mut Vec<String>,
) {
    if command.core_bridge.exposed != command.core_bridge.method.is_some() {
        errors.push(format!(
            "command `{}` coreBridge.exposed must match presence of coreBridge.method",
            command.id
        ));
    }
    if command.transports.tauri.enabled {
        match command.transports.tauri.command.as_deref() {
            Some(name) if !name.is_empty() => {
                if !seen_tauri.insert(name) {
                    errors.push(format!("duplicate Tauri command `{name}`"));
                }
            }
            _ => errors.push(format!(
                "command `{}` has tauri.enabled=true without tauri.command",
                command.id
            )),
        }
    } else if command.transports.tauri.command.is_some() {
        errors.push(format!(
            "command `{}` has tauri.enabled=false but sets tauri.command",
            command.id
        ));
    }

    if command.transports.http.enabled {
        match (
            command.transports.http.method.as_deref(),
            command.transports.http.path.as_deref(),
        ) {
            (Some(method @ ("GET" | "POST")), Some(path)) if path.starts_with("/api/") => {
                http_routes.entry((method, path)).or_default().push(command);
            }
            _ => errors.push(format!(
                "command `{}` has http.enabled=true with invalid method/path",
                command.id
            )),
        }
    } else if command.transports.http.method.is_some() || command.transports.http.path.is_some() {
        errors.push(format!(
            "command `{}` has http.enabled=false but sets http method/path",
            command.id
        ));
    }

    if command.transports.mcp.enabled {
        match command.transports.mcp.tool_name.as_deref() {
            Some(tool_name) if !tool_name.is_empty() => {
                if !seen_mcp.insert(tool_name) {
                    errors.push(format!("duplicate MCP tool `{tool_name}`"));
                }
            }
            _ => errors.push(format!(
                "command `{}` has mcp.enabled=true without mcp.toolName",
                command.id
            )),
        }
        if command.transports.mcp.zero_params && !command.transports.mcp.required_args.is_empty() {
            errors.push(format!(
                "command `{}` cannot set both mcp.zeroParams=true and non-empty mcp.requiredArgs",
                command.id
            ));
        }
    } else if command.transports.mcp.tool_name.is_some()
        || command.transports.mcp.zero_params
        || !command.transports.mcp.required_args.is_empty()
    {
        errors.push(format!(
            "command `{}` has mcp.enabled=false but sets MCP metadata",
            command.id
        ));
    }
}
