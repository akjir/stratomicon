// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal document and vault-file service ([`DocumentService`]) handling read-only loading,
//! validation, file dispatch, off-lock file handles ([`ResolvedVaultFileHandle`]), and routing
//! every vault content mutation strictly through [`MutationCoordinator`].

use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::FileNode;
use stratomicon_library::{encode_base64, mime_type_for_path};
use stratomicon_plugin::{FileDispatchResult, PluginRegistry, ResolvedSyncRules};
use stratomicon_ruleset::{validate, CompiledRegistry};

use crate::config::NomFormatOptions;
use crate::error::CoreError;
use crate::events::{EventBus, ExternalFileReconcileOutcome};
use crate::fs_util::{
    hash_regular_file_bounded_revision, read_regular_file_range, stat_regular_file_etag,
};
use crate::history::{HistoryRestoreRequest, HistoryRestoreResult};
use crate::logging::LogStore;
use crate::mutation::{
    assemble_entity_detail, assemble_entity_detail_degraded, collect_ruleset_authoring_errors,
    validate_layer1_for_path, MutationCoordinator, MutationOrigin, PatchExecutionOptions,
};
use crate::nom::{
    CreateEntityRequest, EntityDetail, EntityMutationResult, EntityPatchKind, IndexStats,
    RawNomSaveResult, RawNomValidation,
};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::files::{
    extract_file_name, extract_folder_path, read_bounded_bytes, DeletedFolder, FileStore,
    MovedVaultFile, OpenedVaultFile, RawTextFileDetail, RenamedFolder, VaultBinaryFile,
    VaultFileEntry, MAX_VAULT_BINARY_BYTES,
};
use crate::storage::vault::OpenVault;

use super::config::{ConfigService, FILE_HANDLER_EXTERNAL};

/// Self-contained validated handle to an existing regular vault file for off-lock reads.
#[derive(Clone, Debug)]
pub struct ResolvedVaultFileHandle {
    canonical_path: PathBuf,
    content_type: &'static str,
    file_name: String,
    relative_path: String,
}

impl ResolvedVaultFileHandle {
    /// Resolves and verifies a self-contained handle to an existing regular vault file from `files`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe or the file is missing/symlinked.
    pub(crate) fn resolve_from_files(
        files: &FileStore,
        relative_path: &str,
    ) -> Result<Self, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        let canonical_path = files.resolve_contained_file(&validated)?;
        Ok(Self {
            canonical_path,
            content_type: mime_type_for_path(validated.as_str()),
            file_name: extract_file_name(validated.as_str()),
            relative_path: validated.as_str().to_owned(),
        })
    }

    /// Returns the validated canonical on-disk path of the vault file.
    #[must_use]
    pub fn canonical_path(&self) -> &Path {
        self.canonical_path.as_path()
    }

    /// Computes the canonical SHA-256 [`Revision`] by streaming file bytes in `8 KiB` chunks
    /// off-lock while enforcing [`MAX_VAULT_BINARY_BYTES`].
    ///
    /// Returns `Ok(None)` when the file was removed before hashing.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is symlinked, exceeds bounds, or fails I/O.
    pub fn compute_bounded_revision(&self) -> Result<Option<Revision>, CoreError> {
        hash_regular_file_bounded_revision(
            &self.canonical_path,
            MAX_VAULT_BINARY_BYTES,
            |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
        )
    }

    /// Returns the inferred static MIME content type for this vault file.
    #[must_use]
    pub const fn content_type(&self) -> &'static str {
        self.content_type
    }

    /// Returns the base file name segment for this vault file.
    #[must_use]
    pub fn file_name(&self) -> &str {
        self.file_name.as_str()
    }

    /// Reads the bounded file bytes and encodes them as Base64 off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, exceeds bounds, or fails I/O.
    pub fn read_base64(&self) -> Result<VaultBinaryFile, CoreError> {
        let bytes = self.read_bounded_bytes()?;
        let revision = Revision::from_bytes(&bytes).into_string();
        let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        Ok(VaultBinaryFile {
            bytes_base64: encode_base64(&bytes),
            file_name: self.file_name.clone(),
            mime_type: self.content_type.to_owned(),
            relative_path: self.relative_path.clone(),
            revision,
            size_bytes,
        })
    }

    /// Reads the bounded raw file bytes off-lock enforcing [`MAX_VAULT_BINARY_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, exceeds bounds, or fails I/O.
    pub fn read_bounded_bytes(&self) -> Result<Vec<u8>, CoreError> {
        read_bounded_bytes(&self.canonical_path, MAX_VAULT_BINARY_BYTES)
    }

    /// Reads at most `length` bytes starting at `start` from this regular vault file off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, or seeking/reading fails.
    pub fn read_range(&self, start: u64, length: usize) -> Result<Vec<u8>, CoreError> {
        read_regular_file_range(&self.canonical_path, start, length)
    }

    /// Returns the normalized vault-relative path of this file.
    #[must_use]
    pub fn relative_path(&self) -> &str {
        self.relative_path.as_str()
    }

    /// Computes a lightweight weak HTTP `ETag` validator and total byte size from a single `lstat`
    /// without reading or hashing the file body.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, or unreadable.
    pub fn stat_etag(&self) -> Result<(String, u64), CoreError> {
        stat_regular_file_etag(&self.canonical_path)
    }
}

/// Coordinates document/file reads over [`OpenVault`] and routes every vault content mutation
/// strictly through [`MutationCoordinator`].
pub(crate) struct DocumentService;

impl DocumentService {
    // --- Read-only document and file operations ---

    /// Loads one `.nom` entity from disk together with live backlinks, outgoing links, Layer 2
    /// validation, and isolated ruleset authoring diagnostics.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity is missing, invalid, or index queries fail.
    pub(crate) fn get_entity(
        open_vault: &OpenVault,
        entity_id: &str,
        rulesets: &CompiledRegistry,
    ) -> Result<EntityDetail, CoreError> {
        let relative_path = open_vault.index().require_relative_path(entity_id)?;
        let absolute_path = open_vault
            .files()
            .resolve_contained_nom_file(&relative_path)?;
        let raw_nom = FileStore::read_bounded_nom_at(&absolute_path)?;
        let file = stratomicon_library::nom_base::parse_nom_base_str(&raw_nom)?;
        assemble_entity_detail(open_vault.index(), &relative_path, raw_nom, file, rulesets)
    }

    /// Classifies and opens any vault file applying native `.nom` routing, local `file-handling`
    /// preferences, plugin dispatch, raw UTF-8 text, and binary fallback.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe/missing or file reading fails.
    pub(crate) fn open_vault_file(
        open_vault: &OpenVault,
        relative_path: &str,
        mime_type: Option<&str>,
        plugins: &PluginRegistry,
        rulesets: &CompiledRegistry,
        config: &ConfigService,
    ) -> Result<OpenedVaultFile, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        let absolute_path = open_vault.files().resolve_contained_file(&validated)?;
        let normalized = validated.as_str();
        if stratomicon_plugin::has_nom_extension(normalized) {
            return open_native_nom_file(open_vault, normalized, rulesets);
        }

        let (sample, size_bytes) = FileStore::read_classification_sample(&absolute_path)?;
        let extension = stratomicon_plugin::extract_lowercase_extension(normalized);
        let folder_path = extract_folder_path(normalized);
        let is_known_extension = extension.as_deref().is_some_and(|extension_token| {
            stratomicon_plugin::is_known_handled_extension(plugins, extension_token)
        });
        let configured_override = if is_known_extension {
            config.configured_file_handler_override(extension.as_deref())
        } else {
            None
        };

        if configured_override == Some(FILE_HANDLER_EXTERNAL) {
            return Ok(OpenedVaultFile::ExternalOpen {
                detected_type: stratomicon_plugin::detect_binary_label(
                    normalized, mime_type, &sample,
                ),
                extension,
                file_name: extract_file_name(normalized),
                folder_path,
                relative_path: normalized.to_owned(),
                size_bytes,
                sync_rules: plugins.sync_rules_for(normalized),
            });
        }

        let dispatch = ConfigService::classify_with_file_handler_override(
            plugins,
            configured_override,
            normalized,
            mime_type,
            &sample,
            size_bytes,
        );

        match dispatch {
            FileDispatchResult::NativeNom => open_native_nom_file(open_vault, normalized, rulesets),
            FileDispatchResult::PluginHandled { .. } => Ok(OpenedVaultFile::PluginHandled {
                dispatch,
                file_name: extract_file_name(normalized),
                relative_path: normalized.to_owned(),
                size_bytes,
                sync_rules: plugins.sync_rules_for(normalized),
            }),
            FileDispatchResult::RawText { size_bytes } => {
                let content = FileStore::read_bounded_raw_text(&absolute_path)?;
                let revision = Revision::from_bytes(content.as_bytes()).into_string();
                Ok(OpenedVaultFile::RawText {
                    content,
                    file_name: extract_file_name(normalized),
                    relative_path: normalized.to_owned(),
                    revision,
                    size_bytes,
                    sync_rules: plugins.sync_rules_for(normalized),
                })
            }
            FileDispatchResult::BinaryUnsupported {
                detected_type,
                size_bytes,
            } => Ok(OpenedVaultFile::BinaryUnsupported {
                detected_type,
                extension,
                file_name: extract_file_name(normalized),
                folder_path,
                is_known_extension,
                relative_path: normalized.to_owned(),
                size_bytes,
                sync_rules: plugins.sync_rules_for(normalized),
            }),
        }
    }

    /// Resolves and verifies a self-contained off-lock handle to an existing regular vault file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe or the file is missing/symlinked.
    pub(crate) fn resolve_vault_file_handle(
        open_vault: &OpenVault,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreError> {
        ResolvedVaultFileHandle::resolve_from_files(open_vault.files(), relative_path)
    }

    /// Validates raw `.nom` text without modifying disk or `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `relative_path` is invalid or index lookup fails.
    pub(crate) fn validate_raw_nom(
        open_vault: &OpenVault,
        relative_path: Option<&str>,
        raw_source: &str,
        rulesets: &CompiledRegistry,
    ) -> Result<RawNomValidation, CoreError> {
        let validated_path = match relative_path {
            Some(raw_path) => Some(RelativeNomPath::parse(raw_path)?),
            None => None,
        };
        match validate_layer1_for_path(open_vault.index(), validated_path.as_ref(), raw_source)? {
            Ok(file) => {
                let validation = validate(&file, rulesets);
                let ruleset_errors = collect_ruleset_authoring_errors(&file);
                Ok(RawNomValidation {
                    diagnostic: None,
                    ruleset_errors,
                    valid: true,
                    validation: Some(validation),
                })
            }
            Err(diagnostic) => Ok(RawNomValidation {
                diagnostic: Some(diagnostic),
                ruleset_errors: Vec::new(),
                valid: false,
                validation: None,
            }),
        }
    }

    // --- Write operations (all routed strictly through MutationCoordinator) ---

    /// Applies a fine-grained block or entity-field patch through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on validation, revision conflict, persistence, or index failure.
    pub(crate) fn apply_entity_patch(
        coordinator: &mut MutationCoordinator<'_>,
        entity_id: &str,
        patch: &EntityPatchKind,
        expected_revision: &Revision,
        options: PatchExecutionOptions<'_>,
    ) -> Result<EntityMutationResult, CoreError> {
        coordinator.apply_entity_patch(entity_id, patch, expected_revision, options)
    }

    /// Creates a new `.nom` entity through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on validation, persistence, or index failure.
    pub(crate) fn create_entity(
        coordinator: &mut MutationCoordinator<'_>,
        request: &CreateEntityRequest,
        indent_width: usize,
        retention_days: i64,
    ) -> Result<EntityDetail, CoreError> {
        coordinator.create_entity(request, indent_width, retention_days)
    }

    /// Restores a previously captured local version history snapshot through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing/corrupt snapshot, stale `expected_revision`, validation, or I/O failure.
    pub(crate) fn restore_document_version(
        coordinator: &mut MutationCoordinator<'_>,
        request: &HistoryRestoreRequest,
    ) -> Result<HistoryRestoreResult, CoreError> {
        coordinator.restore_document_version(request)
    }

    /// Saves a structured [`FileNode`] through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on validation, persistence, or index failure.
    pub(crate) fn save_entity_with_options(
        coordinator: &mut MutationCoordinator<'_>,
        file: &FileNode,
        expected_revision: &Revision,
        options: PatchExecutionOptions<'_>,
    ) -> Result<EntityDetail, CoreError> {
        coordinator.save_entity_with_options(file, expected_revision, options)
    }

    /// Saves raw `.nom` text by entity ID through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on Layer 1, identity, revision conflict, persistence, or index failure.
    pub(crate) fn save_raw_nom(
        coordinator: &mut MutationCoordinator<'_>,
        entity_id: &str,
        raw_source: &str,
        expected_revision: &Revision,
        indent_width: usize,
    ) -> Result<EntityDetail, CoreError> {
        coordinator.save_raw_nom(entity_id, raw_source, expected_revision, indent_width)
    }

    /// Saves raw `.nom` text by relative path (syntax-tolerant) through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, bound, revision conflict, persistence, or index failure.
    pub(crate) fn save_raw_nom_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        raw_source: &str,
        expected_revision: &Revision,
        format_options: NomFormatOptions,
    ) -> Result<RawNomSaveResult, CoreError> {
        coordinator.save_raw_nom_file(relative_path, raw_source, expected_revision, format_options)
    }

    /// Creates a new non-`.nom` binary vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, bound, collision, or persistence failure.
    pub(crate) fn create_binary_vault_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<VaultFileEntry, CoreError> {
        coordinator.create_binary_vault_file(relative_path, bytes)
    }

    /// Creates a new non-`.nom` UTF-8 text file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, content, bound, collision, or persistence failure.
    pub(crate) fn create_raw_text_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        content: &str,
        sync_rules: ResolvedSyncRules,
    ) -> Result<RawTextFileDetail, CoreError> {
        coordinator.create_raw_text_file(relative_path, content, sync_rules)
    }

    /// Saves a raw non-`.nom` UTF-8 text file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, content, bound, revision conflict, or persistence failure.
    pub(crate) fn save_raw_text_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        content: &str,
        expected_revision: &Revision,
        sync_rules: ResolvedSyncRules,
    ) -> Result<RawTextFileDetail, CoreError> {
        coordinator.save_raw_text_file(relative_path, content, expected_revision, sync_rules)
    }

    /// Moves or renames an indexed `.nom` entity through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, missing entity, revision conflict, collision, or I/O failure.
    pub(crate) fn move_entity(
        coordinator: &mut MutationCoordinator<'_>,
        entity_id: &str,
        new_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<EntityDetail, CoreError> {
        coordinator.move_entity(entity_id, new_relative_path, expected_revision)
    }

    /// Deletes a `.nom` entity through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing entity, revision conflict, symlink, or I/O failure.
    pub(crate) fn delete_entity(
        coordinator: &mut MutationCoordinator<'_>,
        entity_id: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<IndexStats, CoreError> {
        coordinator.delete_entity(entity_id, expected_revision)
    }

    /// Copies a `.nom` or non-`.nom` vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, collision, bound, or I/O failure.
    pub(crate) fn copy_vault_file(
        coordinator: &mut MutationCoordinator<'_>,
        source_relative_path: &str,
        target_relative_path: &str,
        indent_width: usize,
    ) -> Result<VaultFileEntry, CoreError> {
        coordinator.copy_vault_file(source_relative_path, target_relative_path, indent_width)
    }

    /// Moves or renames any `.nom` or non-`.nom` vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, missing source, revision conflict, collision, or I/O failure.
    pub(crate) fn move_vault_file(
        coordinator: &mut MutationCoordinator<'_>,
        source_relative_path: &str,
        target_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<MovedVaultFile, CoreError> {
        coordinator.move_vault_file(
            source_relative_path,
            target_relative_path,
            expected_revision,
        )
    }

    /// Deletes any `.nom` or non-`.nom` vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path, missing target, revision conflict, or I/O failure.
    pub(crate) fn delete_vault_file(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<IndexStats, CoreError> {
        coordinator.delete_vault_file(relative_path, expected_revision)
    }

    /// Creates a new vault folder through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, collision, or I/O failure.
    pub(crate) fn create_folder(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
    ) -> Result<Vec<String>, CoreError> {
        coordinator.create_folder(relative_path)
    }

    /// Renames a vault folder in place through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path/name, collision, or disk/index failure.
    pub(crate) fn rename_folder(
        coordinator: &mut MutationCoordinator<'_>,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        coordinator.rename_folder(old_relative_path, new_name)
    }

    /// Moves a vault folder to a new relative path through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, self-move, collision, or disk/index failure.
    pub(crate) fn move_folder(
        coordinator: &mut MutationCoordinator<'_>,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        coordinator.move_folder(old_relative_path, new_relative_path)
    }

    /// Deletes a vault folder through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, missing/non-empty folder, or disk/index failure.
    pub(crate) fn delete_folder(
        coordinator: &mut MutationCoordinator<'_>,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        coordinator.delete_folder(relative_path, recursive)
    }

    /// Reconciles an externally modified vault file through [`MutationCoordinator`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path or `SQLite` reconciliation failure.
    pub(crate) fn reconcile_external_file_change(
        open_vault: &mut OpenVault,
        rulesets: &CompiledRegistry,
        events: &mut EventBus,
        logger: &mut LogStore,
        vault_epoch: u64,
        origin: MutationOrigin,
        relative_path: &str,
    ) -> Result<ExternalFileReconcileOutcome, CoreError> {
        let mut coordinator =
            MutationCoordinator::new(open_vault, rulesets, events, logger, vault_epoch, origin);
        coordinator.reconcile_external_file_change(relative_path)
    }
}

/// Loads any `.nom` file (Layer-1-valid or invalid) from `open_vault` for `open_vault_file`.
fn open_native_nom_file(
    open_vault: &OpenVault,
    normalized_path: &str,
    rulesets: &CompiledRegistry,
) -> Result<OpenedVaultFile, CoreError> {
    let relative_path = RelativeNomPath::parse(normalized_path)?;
    let absolute_path = open_vault
        .files()
        .resolve_contained_nom_file(&relative_path)?;
    let raw_nom = FileStore::read_bounded_nom_at(&absolute_path)?;
    let size_bytes = u64::try_from(raw_nom.len()).unwrap_or(u64::MAX);

    match validate_layer1_for_path(open_vault.index(), Some(&relative_path), &raw_nom)? {
        Ok(file) => {
            let detail = if open_vault.index().is_degraded() {
                let validation = validate(&file, rulesets);
                assemble_entity_detail_degraded(
                    &relative_path,
                    raw_nom,
                    file,
                    validation,
                    open_vault.index().health_status(),
                )
            } else {
                assemble_entity_detail(open_vault.index(), &relative_path, raw_nom, file, rulesets)?
            };
            Ok(OpenedVaultFile::NomEntity {
                detail: Box::new(detail),
                relative_path: relative_path.as_str().to_owned(),
            })
        }
        Err(diagnostic) => {
            let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
            Ok(OpenedVaultFile::InvalidNom {
                diagnostic,
                file_name: extract_file_name(relative_path.as_str()),
                raw_nom,
                relative_path: relative_path.as_str().to_owned(),
                revision,
                size_bytes,
                title: relative_path.title().to_owned(),
            })
        }
    }
}
