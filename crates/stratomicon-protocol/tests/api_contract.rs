// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Machine-readable API contract invariant, `CoreBridge` parity, and error-catalog tests.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fs;
    use std::io::{Error as IoError, ErrorKind};
    use std::path::PathBuf;

    use serde_json::json;
    use stratomicon_core::{CoreError, NomBaseError, NomBaseErrorCode, PluginError};
    use stratomicon_protocol::{load_api_contract, CoreBridgeError, ErrorEnvelopeDto, OccPolicy};

    fn collect_core_bridge_public_methods() -> BTreeSet<String> {
        let bridge_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("src")
            .join("bridge");
        let mut methods = BTreeSet::new();
        let entries = fs::read_dir(&bridge_dir).expect("read src/bridge directory");
        for entry in entries {
            let path = entry.expect("bridge dir entry").path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
                continue;
            }
            let source = fs::read_to_string(&path).expect("read bridge source");
            let prod = source.split("#[cfg(test)]").next().unwrap_or(&source);
            for line in prod.lines() {
                let trimmed = line.trim_start();
                let Some(after_fn) = trimmed.strip_prefix("pub fn ") else {
                    continue;
                };
                let name: String = after_fn
                    .chars()
                    .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '_')
                    .collect();
                if !name.is_empty() {
                    methods.insert(name);
                }
            }
        }
        methods
    }

    fn sample_core_error_codes() -> Vec<&'static str> {
        let nom_error = NomBaseError::new(NomBaseErrorCode::MissingVersionHeader, 1, 1);
        let variants = vec![
            CoreError::BinaryFileTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::BlockNotFound,
            CoreError::CacheEntryTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::CacheInvalidInput,
            CoreError::CacheQuotaExceeded {
                current_bytes: 2,
                max_bytes: 1,
            },
            CoreError::ChangeGroupAlreadyFinished,
            CoreError::ChangeGroupCancelled,
            CoreError::ChangeGroupInvalidInput,
            CoreError::ChangeGroupLimitExceeded { max_limit: 64 },
            CoreError::ChangeGroupNotFound,
            CoreError::ConfigControlCharacter { line: 1 },
            CoreError::ConfigFileTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::ConfigInvalidEscape { line: 1 },
            CoreError::ConfigInvalidKey,
            CoreError::ConfigInvalidScope,
            CoreError::ConfigInvalidValue { line: 1 },
            CoreError::ConfigMaxOptionsExceeded { max_options: 1 },
            CoreError::ConfigMaxScopesExceeded { max_scopes: 1 },
            CoreError::ConfigScopeForbidden,
            CoreError::ConfigUnexpectedToken { line: 1 },
            CoreError::ConfigUnterminatedString { line: 1 },
            CoreError::ConfigValueTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::DuplicateEntityId,
            CoreError::EmptyVaultPath,
            CoreError::EntityDirectiveMismatch,
            CoreError::EntityIdMismatch,
            CoreError::EntityNotFound,
            CoreError::EventSubscriberLimitExceeded { max_subscribers: 1 },
            CoreError::FieldNotFound,
            CoreError::FileNotFound,
            CoreError::FolderAlreadyExists,
            CoreError::FolderMoveIntoSelf,
            CoreError::FolderNotEmpty,
            CoreError::FolderNotFound,
            CoreError::HistoryEntryNotFound,
            CoreError::HistoryInvalidInput,
            CoreError::HistorySnapshotCorrupt,
            CoreError::IndexDegraded,
            CoreError::IndexFailure(Box::new(IoError::other("index"))),
            CoreError::InvalidBinaryContent,
            CoreError::InvalidBlockPatch,
            CoreError::InvalidBlockPosition,
            CoreError::InvalidFileHandlerSelection,
            CoreError::InvalidFolderName,
            CoreError::InvalidIdentifier,
            CoreError::InvalidLinkHandlerSelection,
            CoreError::InvalidLogLevel,
            CoreError::InvalidLogSubsystem,
            CoreError::InvalidQuery {
                detail: "limit out of bounds".to_owned(),
            },
            CoreError::InvalidRawTextPath,
            CoreError::InvalidRelativeFolderPath,
            CoreError::InvalidRelativeNomPath,
            CoreError::InvalidRelativeVaultPath,
            CoreError::InvalidRevision,
            CoreError::InvalidThumbnailBucket,
            CoreError::InvalidVaultName,
            CoreError::InvalidVaultPathSegment,
            CoreError::Io(IoError::new(ErrorKind::NotFound, "missing")),
            CoreError::NomBase(nom_error),
            CoreError::NomFileTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::NullByteInVaultPath,
            CoreError::PathExcluded,
            CoreError::Plugin(PluginError::PluginNotFound),
            CoreError::PluginSecretInvalidInput {
                detail: "bad key".to_owned(),
            },
            CoreError::PluginSecretLimitExceeded { max_limit: 64 },
            CoreError::PreviewUnavailable,
            CoreError::RawTextFileTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::RawTextInvalidContent,
            CoreError::RevisionConflict {
                current_revision: None,
                expected_revision:
                    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                        .to_owned(),
                target: "Notes/A.nom".to_owned(),
            },
            CoreError::SchemaValidationFailed {
                detail: "bad field".to_owned(),
            },
            CoreError::StaleVaultEpoch,
            CoreError::SyncAuthFailed,
            CoreError::SyncConfigInvalid {
                detail: "HTTPS is required.".to_owned(),
            },
            CoreError::SyncConflictInvalidInput,
            CoreError::SyncConflictNotFound,
            CoreError::SyncConflictPayloadUnavailable,
            CoreError::SyncInProgress,
            CoreError::SyncNotConfigured,
            CoreError::SyncPublishConflict,
            CoreError::SyncRemoteUnavailable {
                detail: "Remote timed out.".to_owned(),
            },
            CoreError::SyncStoreCorrupt,
            CoreError::TargetPathExists,
            CoreError::TargetPathIsFile,
            CoreError::ThumbnailInvalidOutput,
            CoreError::ThumbnailOsBackendFailed {
                detail: "os thumbnailer failed".to_owned(),
            },
            CoreError::ThumbnailOsBackendUnavailable {
                detail: "no thumbnailers installed".to_owned(),
            },
            CoreError::ThumbnailProviderFailed {
                detail: "wasm trap".to_owned(),
            },
            CoreError::ThumbnailTimeout,
            CoreError::ThumbnailTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::ThumbnailUnsupportedType,
            CoreError::UnsupportedFileHandlerExtension,
            CoreError::UnsupportedLinkHandlerTarget,
            CoreError::VaultFileLimitExceeded { max_files: 1 },
            CoreError::VaultLimitExceeded { max_vaults: 1 },
            CoreError::VaultMoveIntoSelf,
            CoreError::VaultNotFound,
            CoreError::VaultNotOpen,
            CoreError::VaultPathTooLong {
                length: 2,
                max_length: 1,
            },
            CoreError::WorkspaceStateInvalidPayload,
            CoreError::WorkspaceStateTooLarge {
                length: 2,
                max_length: 1,
            },
        ];
        variants.into_iter().map(|error| error.code()).collect()
    }

    #[test]
    fn embedded_api_contract_loads_and_satisfies_all_invariants() {
        let contract = load_api_contract().expect("api-contract.json must parse");
        assert_eq!(contract.schema_version, "1.0.0");
        assert_eq!(contract.contract_version, "0.3.0");
        assert_eq!(contract.mcp_protocol_version, "2026-07-28");
        assert!(
            contract.commands.len() >= 100,
            "expected full public command catalog"
        );
        assert_eq!(
            contract.validate_invariants(),
            Ok(()),
            "api-contract.json must satisfy all structural and opt-in invariants"
        );
    }

    #[test]
    fn api_contract_core_bridge_methods_match_protocol_crate_exports() {
        let contract = load_api_contract().expect("api-contract.json must parse");
        let bridge_methods = collect_core_bridge_public_methods();
        assert!(
            !bridge_methods.is_empty(),
            "must discover CoreBridge public methods"
        );

        for command in &contract.commands {
            if !command.core_bridge.exposed {
                continue;
            }
            let method = command
                .core_bridge
                .method
                .as_deref()
                .expect("exposed CoreBridge command must name a method");
            assert!(
                bridge_methods.contains(method),
                "command `{}` references missing CoreBridge::{method}",
                command.id
            );
        }
    }

    #[test]
    fn api_contract_error_catalog_covers_core_nom_base_plugin_and_bridge_codes() {
        let contract = load_api_contract().expect("api-contract.json must parse");
        let declared_codes: BTreeSet<&str> = contract
            .error_codes
            .iter()
            .map(|entry| entry.code.as_str())
            .collect();

        for code in sample_core_error_codes() {
            assert!(
                declared_codes.contains(code),
                "CoreError code `{code}` missing from api-contract.json errorCodes"
            );
        }

        let nom_base_codes = [
            NomBaseErrorCode::DuplicateIdentifier,
            NomBaseErrorCode::InvalidBlockHeader,
            NomBaseErrorCode::InvalidDirectiveName,
            NomBaseErrorCode::InvalidEscapeSequence,
            NomBaseErrorCode::InvalidIdentifier,
            NomBaseErrorCode::InvalidStructure,
            NomBaseErrorCode::InvalidTimestamp,
            NomBaseErrorCode::LimitExceeded,
            NomBaseErrorCode::MissingDirectiveArgument,
            NomBaseErrorCode::MissingVersionHeader,
            NomBaseErrorCode::UnclosedBlock,
            NomBaseErrorCode::UnexpectedToken,
            NomBaseErrorCode::UnsupportedVersion,
            NomBaseErrorCode::UnterminatedString,
        ];
        for code in nom_base_codes {
            let wire_code = CoreError::NomBase(NomBaseError::new(code, 1, 1)).code();
            assert!(
                declared_codes.contains(wire_code),
                "NomBaseErrorCode wire code `{wire_code}` missing from api-contract.json"
            );
        }

        assert!(declared_codes.contains(CoreBridgeError::StateUnavailable.code()));
        for required_code in [
            "revision_conflict",
            "invalid_revision",
            "index_degraded",
            "schema_validation_failed",
            "stale_vault_epoch",
            "vault_switch_locked_by_app",
            "invalid_tool_arguments",
        ] {
            assert!(
                declared_codes.contains(required_code),
                "required error code `{required_code}` missing from api-contract.json"
            );
        }

        let invalid_rev = ErrorEnvelopeDto::from_core_error(&CoreError::InvalidRevision);
        let invalid_rev_json =
            serde_json::to_value(&invalid_rev).expect("serialize invalid_revision");
        assert_eq!(invalid_rev_json["code"], json!("invalid_revision"));
        assert!(invalid_rev_json.get("expectedRevision").is_none());

        let degraded = ErrorEnvelopeDto::from_core_error(&CoreError::IndexDegraded);
        let degraded_json = serde_json::to_value(&degraded).expect("serialize index_degraded");
        assert_eq!(degraded_json["code"], json!("index_degraded"));
        assert!(degraded_json.get("currentRevision").is_none());
    }

    #[test]
    fn api_contract_validator_rejects_opt_in_and_occ_drift() {
        let mut contract = load_api_contract().expect("api-contract.json must parse");

        let mut bad_mcp = contract.clone();
        let get_settings = bad_mcp
            .commands
            .iter_mut()
            .find(|command| command.id == "get_settings")
            .expect("get_settings must exist");
        get_settings.transports.mcp.enabled = false;
        assert!(
            bad_mcp.validate_invariants().is_err(),
            "disabled MCP command with lingering toolName must fail validation"
        );

        let mut bad_occ = contract.clone();
        let save_entity = bad_occ
            .commands
            .iter_mut()
            .find(|command| command.id == "save_entity")
            .expect("save_entity must exist");
        assert_eq!(save_entity.occ_policy, OccPolicy::Required);
        save_entity
            .error_codes
            .retain(|code| code != "revision_conflict");
        assert!(
            bad_occ.validate_invariants().is_err(),
            "OCC command missing revision_conflict error code must fail validation"
        );

        contract.commands[0]
            .error_codes
            .push("invented_undocumented_error".to_owned());
        assert!(
            contract.validate_invariants().is_err(),
            "undeclared error code reference must fail validation"
        );
    }
}
