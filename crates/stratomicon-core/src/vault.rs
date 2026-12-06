// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local vault filesystem coordinator unifying canonical `.nom` files and the `SQLite` index.

use std::fs;
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::{
    compose_renamed_folder_relative_path, is_valid_folder_name, rewrite_relative_path_prefix,
};

use crate::config_types::NomFormatOptions;
use crate::error::CoreError;
use crate::files::{
    discover_vault_files, ensure_safe_move_target, extract_file_name,
    prepare_contained_folder_rename, rename_directory_on_disk, resolve_contained_vault_file,
    OpenedVaultFile, RenamedFolder, VaultFileEntry,
};
use crate::fs_util::write_utf8_atomically;
use crate::index::{DocumentFilter, VaultIndex, INDEX_FILE_NAME};
use crate::inline::is_valid_identifier;
use crate::model::{
    instantiate_from_template, slugify_identifier, BlockPayload, DocumentKind, DocumentSummary,
    IndexStats, NomDocument, QueryBlockResult,
};

pub use crate::model::DocumentDetail;
use crate::nom_diagnostic::{build_nom_diagnostic, NomDiagnostic};
use crate::nom_lexer::MAX_NOM_FILE_BYTES;
use crate::nom_parser::{find_document_id_span, parse_nom_document, parse_nom_document_detailed};
use crate::nom_serializer::{format_nom_source, serialize_nom_document_with_indent};
use crate::runtime::{
    RelativeFolderPath, RelativeNomPath, RelativeVaultPath, VaultPath,
    EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY, NOM_EXTENSION,
};
use crate::starter_vault::seed_starter_vault;

/// Fallback filename stem used when creating a document with an empty or unsanitizable title.
const DEFAULT_UNTITLED_STEM: &str = "Untitled";

/// Maximum UTF-8 byte length for a filename stem derived from a requested document title.
const MAX_DERIVED_FILENAME_STEM_BYTES: usize = 200;

/// Maximum number of non-hidden directories scanned inside a single vault.
const MAX_VAULT_FOLDERS: usize = 5_000;

/// Parameters used to create a new `.nom` document (blank or instantiated from a template).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreateDocumentRequest {
    /// Classification of the new document (`note` or `template`).
    pub kind: DocumentKind,
    /// Optional explicit relative `.nom` path; auto-generated when omitted.
    pub relative_path: Option<String>,
    /// Optional template document ID whose building blocks should be cloned.
    pub template_id: Option<String>,
    /// Requested document name used to derive the `.nom` filename when `relative_path` is omitted.
    pub title: String,
}

/// Outcome produced when reconciling an external `.nom` file change against the `SQLite` index.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ExternalNomReconcile {
    /// A new `.nom` file was parsed and inserted into the index.
    Created {
        /// Stable document identifier.
        document_id: String,
        /// Parsed document kind (`note` or `template`).
        kind: DocumentKind,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A previously indexed `.nom` file was removed from disk and deleted from the index.
    Deleted {
        /// Stable identifier of the removed document.
        document_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A `.nom` file on disk failed parsing or collided on document ID and was removed from the index.
    Invalidated {
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// An existing document identifier appeared at a different `.nom` path.
    Moved {
        /// Stable document identifier.
        document_id: String,
        /// Normalized relative `.nom` path after relocation.
        new_relative_path: String,
        /// Normalized relative `.nom` path before relocation.
        old_relative_path: String,
    },
    /// File was absent on disk and not present in the index.
    Unchanged,
    /// An existing `.nom` file changed on disk and was re-indexed in place.
    Updated {
        /// Stable document identifier.
        document_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
}

/// Outcome returned after saving raw `.nom` text directly to an existing vault `.nom` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RawNomSaveResult {
    /// File was saved to disk with syntax, validation, or duplicate-ID errors and removed from `SQLite`.
    Invalid {
        /// Structured syntax or validation diagnostic with highlight coordinates.
        diagnostic: NomDiagnostic,
        /// Exact raw `.nom` text written to disk.
        raw_nom: String,
        /// Normalized relative `.nom` file path inside the vault.
        relative_path: String,
        /// Aggregate `SQLite` index statistics reflecting the updated vault state.
        stats: IndexStats,
        /// Document display title derived from the `.nom` filename stem.
        title: String,
    },
    /// File parsed cleanly, serialized canonically, persisted to disk, and updated `SQLite`.
    Valid {
        /// Complete resolved `.nom` document detail.
        detail: Box<DocumentDetail>,
    },
}

/// High-level vault snapshot returned after opening or switching a vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultSnapshot {
    /// Indexed summaries for all `.nom` documents in the vault.
    pub documents: Vec<DocumentSummary>,
    /// Sorted list of all non-hidden regular files in the vault (`.nom` and non-`.nom`).
    pub files: Vec<VaultFileEntry>,
    /// Sorted normalized relative paths of all non-hidden folders in the vault.
    pub folders: Vec<String>,
    /// Aggregate `SQLite` index statistics.
    pub stats: IndexStats,
    /// Normalized local vault directory path.
    pub vault_path: String,
}

/// Coordinates canonical `.nom` file operations on disk with the disposable `SQLite` index.
pub struct VaultService {
    index: VaultIndex,
    root_directory: PathBuf,
    vault_path: VaultPath,
}

impl VaultService {
    /// Opens a local vault directory, optionally seeding starter `.nom` files when empty,
    /// and builds the disposable `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid or vault initialization fails.
    pub fn open(raw_vault_path: &str, seed_if_empty: bool) -> Result<Self, CoreError> {
        let vault_path = VaultPath::parse(raw_vault_path)?;
        let root_directory = PathBuf::from(vault_path.as_str());
        fs::create_dir_all(&root_directory)?;
        ensure_vault_internal_directories(&root_directory)?;

        if seed_if_empty && !directory_has_nom_files(&root_directory)? {
            seed_starter_vault(&root_directory)?;
        }

        let database_path = root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(INDEX_FILE_NAME);
        let mut index = VaultIndex::open(database_path)?;
        index.rebuild_from_vault_directory(&root_directory)?;

        Ok(Self {
            index,
            root_directory,
            vault_path,
        })
    }

    /// Creates a new `.nom` file on disk using `indent_width` space indentation and indexes it.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, template lookup, disk write, or indexing fails.
    pub fn create_document(
        &mut self,
        request: &CreateDocumentRequest,
        indent_width: usize,
    ) -> Result<DocumentDetail, CoreError> {
        let relative_path = self.resolve_create_path(request)?;
        let absolute_path = self.absolute_path_for(&relative_path);
        if absolute_path.exists() {
            return Err(CoreError::TargetPathExists);
        }

        let prefix = match request.kind {
            DocumentKind::Note => "doc",
            DocumentKind::Template => "tpl",
        };
        let document_id = self.allocate_unique_document_id(prefix, relative_path.title())?;
        let document = self.build_new_document(request, &document_id)?;
        let serialized = serialize_nom_document_with_indent(&document, indent_width)?;
        write_file_atomically(&absolute_path, &serialized)?;
        self.index.upsert_document(&relative_path, &document)?;
        self.get_document(&document.id)
    }

    /// Creates a new directory inside the open vault and returns the refreshed folder list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder path is unsafe, already exists, or creation fails.
    pub fn create_folder(&mut self, raw_relative_path: &str) -> Result<Vec<String>, CoreError> {
        let folder_path = RelativeFolderPath::parse(raw_relative_path)?;
        let absolute_path = self.root_directory.join(folder_path.as_str());
        if absolute_path.exists() {
            return Err(CoreError::TargetPathExists);
        }
        fs::create_dir_all(&absolute_path)?;
        self.list_folders()
    }

    /// Deletes a `.nom` document from disk and removes it from the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the document does not exist or deletion fails.
    pub fn delete_document(&mut self, document_id: &str) -> Result<IndexStats, CoreError> {
        let relative_path = self.require_relative_path(document_id)?;
        let absolute_path = self.absolute_path_for(&relative_path);
        if absolute_path.exists() {
            fs::remove_file(&absolute_path)?;
        }
        self.index.delete_document(document_id)?;
        self.index.get_stats()
    }

    /// Finds the indexed document identifier for a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index query fails.
    pub(crate) fn find_document_id_by_path(
        &self,
        relative_path: &str,
    ) -> Result<Option<String>, CoreError> {
        self.index.find_document_id_by_path(relative_path)
    }

    /// Finds the normalized relative `.nom` path currently indexed for `document_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index query fails.
    pub(crate) fn find_relative_path(
        &self,
        document_id: &str,
    ) -> Result<Option<String>, CoreError> {
        Ok(self
            .index
            .find_relative_path(document_id)?
            .map(|path| path.as_str().to_owned()))
    }

    /// Loads one document from disk together with live backlinks, outgoing links, and query results.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the document cannot be found, read, parsed, or queried.
    pub fn get_document(&self, document_id: &str) -> Result<DocumentDetail, CoreError> {
        let relative_path = self.require_relative_path(document_id)?;
        let absolute_path = self.absolute_path_for(&relative_path);
        let raw_nom = read_bounded_nom_file(&absolute_path)?;
        let document = parse_nom_document(&raw_nom)?;
        let backlinks = self.index.get_backlinks(document_id)?;
        let outgoing_links = self.index.get_outgoing_links(document_id)?;
        let query_results = self.evaluate_query_blocks(&document)?;
        let stats = self.index.get_stats()?;

        Ok(DocumentDetail {
            backlinks,
            document,
            outgoing_links,
            query_results,
            raw_nom,
            relative_path: relative_path.as_str().to_owned(),
            stats,
            title: relative_path.title().to_owned(),
        })
    }

    /// Lists or searches documents via the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if the `SQLite` query fails.
    pub fn list_documents(
        &self,
        filter: &DocumentFilter,
    ) -> Result<Vec<DocumentSummary>, CoreError> {
        self.index.list_documents(filter)
    }

    /// Lists all non-hidden relative folder paths currently present in the vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory traversal or path validation fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        discover_vault_folders(&self.root_directory)
    }

    /// Lists all non-hidden regular files in the vault (including non-`.nom` files).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or index lookup fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        let documents = self.index.list_documents(&DocumentFilter::default())?;
        discover_vault_files(&self.root_directory, &documents)
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable document ID and all interlinks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the document does not exist, target path is unsafe or already exists,
    /// or the move fails.
    pub fn move_document(
        &mut self,
        document_id: &str,
        new_relative_path: &str,
    ) -> Result<DocumentDetail, CoreError> {
        let current_relative = self.require_relative_path(document_id)?;
        let target_relative = RelativeNomPath::parse(new_relative_path)?;
        if current_relative == target_relative {
            return self.get_document(document_id);
        }

        let source_absolute = self.absolute_path_for(&current_relative);
        let source_meta = fs::symlink_metadata(&source_absolute)?;
        if source_meta.file_type().is_symlink() || !source_meta.is_file() {
            return Err(CoreError::InvalidRelativeNomPath);
        }
        let canonical_source = fs::canonicalize(&source_absolute)?;
        let target_absolute = ensure_safe_move_target(
            &self.root_directory,
            &canonical_source,
            current_relative.as_str(),
            target_relative.as_str(),
        )?;

        let raw_nom = read_bounded_nom_file(&source_absolute)?;
        let document = parse_nom_document(&raw_nom)?;
        fs::rename(&source_absolute, &target_absolute)?;
        self.index.upsert_document(&target_relative, &document)?;
        self.get_document(document_id)
    }

    /// Opens any existing `.nom` file by relative path, returning [`OpenedVaultFile::NativeNom`]
    /// when valid or [`OpenedVaultFile::InvalidNom`] with a highlightable diagnostic when malformed.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe, missing, symlinked, oversized, or unreadable.
    pub(crate) fn open_nom_file(
        &self,
        relative_path: &RelativeNomPath,
    ) -> Result<OpenedVaultFile, CoreError> {
        let vault_path = RelativeVaultPath::parse(relative_path.as_str())?;
        let absolute_path = resolve_contained_vault_file(&self.root_directory, &vault_path)?;
        let raw_nom = read_bounded_nom_file(&absolute_path)?;
        let size_bytes = u64::try_from(raw_nom.len()).unwrap_or(u64::MAX);

        match self.validate_nom_for_path(Some(relative_path), &raw_nom)? {
            Ok(document) => {
                let backlinks = self.index.get_backlinks(&document.id)?;
                let outgoing_links = self.index.get_outgoing_links(&document.id)?;
                let query_results = self.evaluate_query_blocks(&document)?;
                let stats = self.index.get_stats()?;
                Ok(OpenedVaultFile::NativeNom {
                    detail: Box::new(DocumentDetail {
                        backlinks,
                        document,
                        outgoing_links,
                        query_results,
                        raw_nom,
                        relative_path: relative_path.as_str().to_owned(),
                        stats,
                        title: relative_path.title().to_owned(),
                    }),
                    relative_path: relative_path.as_str().to_owned(),
                })
            }
            Err(diagnostic) => Ok(OpenedVaultFile::InvalidNom {
                diagnostic,
                file_name: extract_file_name(relative_path.as_str()),
                raw_nom,
                relative_path: relative_path.as_str().to_owned(),
                size_bytes,
                title: relative_path.title().to_owned(),
            }),
        }
    }

    /// Reconciles an externally created, modified, moved, or deleted `.nom` file against the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reading or updating the `SQLite` index fails.
    pub(crate) fn reconcile_external_nom_file(
        &mut self,
        relative_path: &RelativeNomPath,
    ) -> Result<ExternalNomReconcile, CoreError> {
        let absolute_path = self.absolute_path_for(relative_path);
        if absolute_path.is_file() {
            let Ok(raw_nom) = read_bounded_nom_file(&absolute_path) else {
                return self.invalidate_indexed_path(relative_path);
            };
            let Ok(document) = self.validate_nom_for_path(Some(relative_path), &raw_nom)? else {
                return self.invalidate_indexed_path(relative_path);
            };
            let previous_path = self.index.find_relative_path(&document.id)?;
            if let Some(previous_id_at_path) = self
                .index
                .find_document_id_by_path(relative_path.as_str())?
            {
                if previous_id_at_path != document.id {
                    self.index.delete_document(&previous_id_at_path)?;
                }
            }
            self.index.upsert_document(relative_path, &document)?;
            return Ok(match previous_path {
                None => ExternalNomReconcile::Created {
                    document_id: document.id,
                    kind: document.kind,
                    relative_path: relative_path.as_str().to_owned(),
                },
                Some(old_path) if old_path.as_str() != relative_path.as_str() => {
                    ExternalNomReconcile::Moved {
                        document_id: document.id,
                        new_relative_path: relative_path.as_str().to_owned(),
                        old_relative_path: old_path.as_str().to_owned(),
                    }
                }
                Some(_) => ExternalNomReconcile::Updated {
                    document_id: document.id,
                    relative_path: relative_path.as_str().to_owned(),
                },
            });
        }

        if let Some(existing_id) = self
            .index
            .find_document_id_by_path(relative_path.as_str())?
        {
            self.index.delete_document(&existing_id)?;
            return Ok(ExternalNomReconcile::Deleted {
                document_id: existing_id,
                relative_path: relative_path.as_str().to_owned(),
            });
        }
        Ok(ExternalNomReconcile::Unchanged)
    }

    /// Deletes the `SQLite` database file and rebuilds it completely from canonical `.nom` files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if removing or rebuilding the index fails.
    pub fn rebuild_index(&mut self) -> Result<IndexStats, CoreError> {
        let database_path = self.index.database_path().to_path_buf();
        let placeholder_path = self
            .root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join("rebuild-staging.sqlite3");

        let staging_index = VaultIndex::open(placeholder_path.clone())?;
        let previous_index = std::mem::replace(&mut self.index, staging_index);
        drop(previous_index);

        remove_file_if_exists(&database_path)?;
        let mut rebuilt_index = VaultIndex::open(database_path)?;
        let stats = rebuilt_index.rebuild_from_vault_directory(&self.root_directory)?;
        let old_staging = std::mem::replace(&mut self.index, rebuilt_index);
        drop(old_staging);
        remove_file_if_exists(&placeholder_path)?;
        Ok(stats)
    }

    /// Renames a folder in place inside the open vault, updating all indexed descendant `.nom` paths
    /// atomically while preserving every stable document identifier and interlink.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the source path is invalid, symlinked, or missing, `new_name` is
    /// invalid, a folder or file with the target name already exists, or persistence fails.
    pub fn rename_folder(
        &mut self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let source_folder = RelativeFolderPath::parse(old_relative_path)?;
        let trimmed_name = new_name.trim();
        if !is_valid_folder_name(trimmed_name) {
            return Err(CoreError::InvalidFolderName);
        }
        let target_raw = compose_renamed_folder_relative_path(source_folder.as_str(), trimmed_name)
            .ok_or(CoreError::InvalidFolderName)?;
        let target_folder =
            RelativeFolderPath::parse(&target_raw).map_err(|_| CoreError::InvalidFolderName)?;
        let resolved =
            prepare_contained_folder_rename(&self.root_directory, &source_folder, &target_folder)?;

        if source_folder == target_folder {
            return Ok(RenamedFolder {
                folders: self.list_folders()?,
                moved_document_count: 0,
                new_relative_path: target_folder.as_str().to_owned(),
                old_relative_path: source_folder.as_str().to_owned(),
            });
        }

        let current_folders = self.list_folders()?;
        validate_descendant_folder_paths(
            &current_folders,
            source_folder.as_str(),
            target_folder.as_str(),
        )?;
        let planned_updates = self
            .index
            .plan_folder_prefix_rename(source_folder.as_str(), target_folder.as_str())?;

        rename_directory_on_disk(
            &resolved.source_absolute,
            &resolved.target_absolute,
            resolved.is_case_only_same_dir,
        )?;
        if let Err(index_error) = self.index.apply_folder_prefix_rename(&planned_updates) {
            let _ = rename_directory_on_disk(
                &resolved.target_absolute,
                &resolved.source_absolute,
                resolved.is_case_only_same_dir,
            );
            return Err(index_error);
        }

        Ok(RenamedFolder {
            folders: self.list_folders()?,
            moved_document_count: planned_updates.len(),
            new_relative_path: target_folder.as_str().to_owned(),
            old_relative_path: source_folder.as_str().to_owned(),
        })
    }

    /// Validates, serializes with `indent_width` spaces, and atomically writes an edited [`NomDocument`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the document does not exist, fails validation, or cannot be saved.
    pub fn save_document(
        &mut self,
        document: &NomDocument,
        indent_width: usize,
    ) -> Result<DocumentDetail, CoreError> {
        document.validate()?;
        let relative_path = self.require_relative_path(&document.id)?;
        let absolute_path = self.absolute_path_for(&relative_path);
        let serialized = serialize_nom_document_with_indent(document, indent_width)?;
        write_file_atomically(&absolute_path, &serialized)?;
        self.index.upsert_document(&relative_path, document)?;
        self.get_document(&document.id)
    }

    /// Parses raw `.nom` text, verifies ID preservation, and writes canonical `.nom` using `indent_width` spaces.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on syntax errors, mismatched IDs, disk failures, or index failures.
    pub fn save_raw_nom(
        &mut self,
        document_id: &str,
        raw_source: &str,
        indent_width: usize,
    ) -> Result<DocumentDetail, CoreError> {
        let parsed = parse_nom_document(raw_source)?;
        if parsed.id != document_id {
            return Err(CoreError::DocumentIdMismatch);
        }
        self.save_document(&parsed, indent_width)
    }

    /// Persists raw `.nom` source text applying `format_options` when the document is valid.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe, missing, symlinked, exceeds size bounds,
    /// or disk/index persistence fails.
    pub fn save_raw_nom_file(
        &mut self,
        relative_path: &str,
        raw_source: &str,
        format_options: NomFormatOptions,
    ) -> Result<RawNomSaveResult, CoreError> {
        let validated = RelativeNomPath::parse(relative_path)?;
        let vault_path = RelativeVaultPath::parse(validated.as_str())?;
        let absolute_path = resolve_contained_vault_file(&self.root_directory, &vault_path)?;
        if raw_source.len() > MAX_NOM_FILE_BYTES {
            return Err(CoreError::NomFileTooLarge {
                length: raw_source.len(),
                max_length: MAX_NOM_FILE_BYTES,
            });
        }

        let previous_id_at_path = self.index.find_document_id_by_path(validated.as_str())?;
        match self.validate_nom_for_path(Some(&validated), raw_source)? {
            Ok(document) => {
                let output_source = if format_options.auto_format {
                    format_nom_source(raw_source, format_options.tab_width)?
                } else {
                    raw_source.to_owned()
                };
                write_file_atomically(&absolute_path, &output_source)?;
                if let Some(previous_id) = previous_id_at_path {
                    if previous_id != document.id {
                        self.index.delete_document(&previous_id)?;
                    }
                }
                self.index.upsert_document(&validated, &document)?;
                let detail = self.get_document(&document.id)?;
                Ok(RawNomSaveResult::Valid {
                    detail: Box::new(detail),
                })
            }
            Err(diagnostic) => {
                write_file_atomically(&absolute_path, raw_source)?;
                if let Some(previous_id) = previous_id_at_path {
                    self.index.delete_document(&previous_id)?;
                }
                let stats = self.index.get_stats()?;
                Ok(RawNomSaveResult::Invalid {
                    diagnostic,
                    raw_nom: raw_source.to_owned(),
                    relative_path: validated.as_str().to_owned(),
                    stats,
                    title: validated.title().to_owned(),
                })
            }
        }
    }

    /// Validates raw `.nom` text without modifying disk or `SQLite`, returning a [`NomDiagnostic`]
    /// on syntax, validation, or duplicate-ID failures.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `relative_path` is invalid or `SQLite` lookup fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<Option<NomDiagnostic>, CoreError> {
        let validated_path = match relative_path {
            Some(raw_path) => Some(RelativeNomPath::parse(raw_path)?),
            None => None,
        };
        match self.validate_nom_for_path(validated_path.as_ref(), raw_source)? {
            Ok(_) => Ok(None),
            Err(diagnostic) => Ok(Some(diagnostic)),
        }
    }

    /// Returns a full list snapshot and index stats for the currently open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if querying the index fails.
    pub fn snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        let documents = self.index.list_documents(&DocumentFilter::default())?;
        let files = discover_vault_files(&self.root_directory, &documents)?;
        let folders = self.list_folders()?;
        let stats = self.index.get_stats()?;
        Ok(VaultSnapshot {
            documents,
            files,
            folders,
            stats,
            vault_path: self.vault_path.as_str().to_owned(),
        })
    }

    /// Returns the filesystem root directory of the open vault.
    #[must_use]
    pub(crate) fn root_directory(&self) -> &Path {
        self.root_directory.as_path()
    }

    /// Returns the validated vault path.
    #[must_use]
    pub const fn vault_path(&self) -> &VaultPath {
        &self.vault_path
    }

    /// Resolves a validated relative `.nom` path against the vault root.
    fn absolute_path_for(&self, relative_path: &RelativeNomPath) -> PathBuf {
        self.root_directory.join(relative_path.as_str())
    }

    /// Generates a unique document identifier that does not collide with existing indexed IDs.
    fn allocate_unique_document_id(&self, prefix: &str, title: &str) -> Result<String, CoreError> {
        let seed = current_timestamp_millis();
        for attempt in 0..1000_u64 {
            let candidate = slugify_identifier(prefix, title, seed + attempt);
            if self.index.find_relative_path(&candidate)?.is_none() {
                return Ok(candidate);
            }
        }
        Err(CoreError::DuplicateDocumentId)
    }

    /// Constructs the initial [`NomDocument`] either from a template or as a minimal starter document.
    fn build_new_document(
        &self,
        request: &CreateDocumentRequest,
        document_id: &str,
    ) -> Result<NomDocument, CoreError> {
        if let Some(template_id) = &request.template_id {
            let template_detail = self.get_document(template_id)?;
            let mut created = instantiate_from_template(&template_detail.document, document_id)?;
            created.kind = request.kind;
            if request.kind == DocumentKind::Template {
                created.template_id = None;
            }
            return Ok(created);
        }

        let document = NomDocument {
            blocks: Vec::new(),
            id: document_id.to_owned(),
            kind: request.kind,
            tags: Vec::new(),
            template_id: None,
        };
        document.validate()?;
        Ok(document)
    }

    /// Evaluates every `query` building block in `document` against the `SQLite` index.
    fn evaluate_query_blocks(
        &self,
        document: &NomDocument,
    ) -> Result<Vec<QueryBlockResult>, CoreError> {
        let mut results = Vec::new();
        for block in &document.blocks {
            if let BlockPayload::Query(query) = &block.payload {
                let documents = self.index.execute_query_block(query)?;
                results.push(QueryBlockResult {
                    block_id: block.id.clone(),
                    documents,
                });
            }
        }
        Ok(results)
    }

    /// Removes any previously indexed document at `relative_path` after external corruption.
    fn invalidate_indexed_path(
        &mut self,
        relative_path: &RelativeNomPath,
    ) -> Result<ExternalNomReconcile, CoreError> {
        if let Some(existing_id) = self
            .index
            .find_document_id_by_path(relative_path.as_str())?
        {
            self.index.delete_document(&existing_id)?;
        }
        Ok(ExternalNomReconcile::Invalidated {
            relative_path: relative_path.as_str().to_owned(),
        })
    }

    /// Validates raw `.nom` text and checks for duplicate document IDs against other vault files.
    fn validate_nom_for_path(
        &self,
        relative_path: Option<&RelativeNomPath>,
        raw_source: &str,
    ) -> Result<Result<NomDocument, NomDiagnostic>, CoreError> {
        let document = match parse_nom_document_detailed(raw_source) {
            Ok(parsed) => parsed,
            Err(diagnostic) => return Ok(Err(diagnostic)),
        };

        if let Some(existing_path) = self.index.find_relative_path(&document.id)? {
            let same_file = relative_path.is_some_and(|current| current == &existing_path);
            if !same_file {
                let id_span = find_document_id_span(raw_source);
                let diagnostic =
                    build_nom_diagnostic(raw_source, &CoreError::DuplicateDocumentId, id_span);
                return Ok(Err(diagnostic));
            }
        }
        Ok(Ok(document))
    }

    /// Looks up the relative path for `document_id`, returning [`CoreError::DocumentNotFound`] if absent.
    fn require_relative_path(&self, document_id: &str) -> Result<RelativeNomPath, CoreError> {
        if !is_valid_identifier(document_id) {
            return Err(CoreError::InvalidIdentifier);
        }
        self.index
            .find_relative_path(document_id)?
            .ok_or(CoreError::DocumentNotFound)
    }

    /// Resolves either the user-requested relative path or a readable filename derived from `request.title`.
    fn resolve_create_path(
        &self,
        request: &CreateDocumentRequest,
    ) -> Result<RelativeNomPath, CoreError> {
        if let Some(raw_relative) = &request.relative_path {
            let trimmed = raw_relative.trim();
            if !trimmed.is_empty() {
                return RelativeNomPath::parse(trimmed);
            }
        }

        let stem = derive_filename_stem_from_title(&request.title);
        let candidate = match request.kind {
            DocumentKind::Note => format!("{stem}{NOM_EXTENSION}"),
            DocumentKind::Template => format!("templates/{stem}{NOM_EXTENSION}"),
        };
        let parsed = RelativeNomPath::parse(&candidate)?;
        if !self.absolute_path_for(&parsed).exists() {
            return Ok(parsed);
        }
        Err(CoreError::TargetPathExists)
    }
}

/// Returns current UNIX time in milliseconds for unique ID discriminators and temp files.
fn current_timestamp_millis() -> u64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis());
    u64::try_from(millis % 1_000_000_000).unwrap_or(0)
}

/// Derives a safe cross-platform readable `.nom` filename stem from an arbitrary title string.
fn derive_filename_stem_from_title(raw_title: &str) -> String {
    let capacity = raw_title.len().min(MAX_DERIVED_FILENAME_STEM_BYTES);
    let mut sanitized = String::with_capacity(capacity);
    let mut previous_was_space = true;

    for character in raw_title.chars() {
        let is_forbidden = character.is_control()
            || matches!(
                character,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            );
        if is_forbidden || character.is_whitespace() {
            if !previous_was_space && sanitized.len() < MAX_DERIVED_FILENAME_STEM_BYTES {
                sanitized.push(' ');
                previous_was_space = true;
            }
            continue;
        }
        if sanitized.len() + character.len_utf8() > MAX_DERIVED_FILENAME_STEM_BYTES {
            break;
        }
        sanitized.push(character);
        previous_was_space = false;
    }

    let cleaned = sanitized.trim().trim_start_matches(['.', ' ']).trim();
    if cleaned.is_empty() {
        DEFAULT_UNTITLED_STEM.to_owned()
    } else {
        cleaned.to_owned()
    }
}

/// Checks whether `vault_root` already contains at least one non-hidden `.nom` file.
fn directory_has_nom_files(vault_root: &Path) -> Result<bool, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        if scan_dir_for_any_nom(&directory, &mut pending)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Discovers all non-hidden directories inside `vault_root` sorted lexicographically.
fn discover_vault_folders(vault_root: &Path) -> Result<Vec<String>, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_folders(vault_root, &directory, &mut pending, &mut discovered)?;
    }
    discovered.sort();
    Ok(discovered)
}

/// Creates `directory` when absent and rejects existing files or symlinks at that path.
fn ensure_real_directory(directory: &Path) -> Result<(), CoreError> {
    match fs::symlink_metadata(directory) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(CoreError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    "Vault metadata path must be a regular directory.",
                )));
            }
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            fs::create_dir_all(directory)?;
            Ok(())
        }
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Ensures the hidden `.stratomicon/` metadata and `.stratomicon/plugins/` directories exist safely.
fn ensure_vault_internal_directories(root_directory: &Path) -> Result<(), CoreError> {
    let internal_dir = root_directory.join(INTERNAL_METADATA_DIRECTORY);
    ensure_real_directory(&internal_dir)?;
    let plugins_dir = internal_dir.join(EXTERNAL_PLUGINS_SUBDIRECTORY);
    ensure_real_directory(&plugins_dir)
}

/// Reads a single `.nom` file enforcing [`MAX_NOM_FILE_BYTES`] before allocating file contents.
fn read_bounded_nom_file(path: &Path) -> Result<String, CoreError> {
    let metadata = fs::metadata(path)?;
    let length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if length > MAX_NOM_FILE_BYTES {
        return Err(CoreError::NomFileTooLarge {
            length,
            max_length: MAX_NOM_FILE_BYTES,
        });
    }
    Ok(fs::read_to_string(path)?)
}

/// Validates and records one discovered folder path while enforcing [`MAX_VAULT_FOLDERS`].
fn record_discovered_folder(
    vault_root: &Path,
    entry_path: &Path,
    discovered: &mut Vec<String>,
) -> Result<(), CoreError> {
    if discovered.len() >= MAX_VAULT_FOLDERS {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_VAULT_FOLDERS,
        });
    }
    let relative = entry_path
        .strip_prefix(vault_root)
        .map_err(|_| CoreError::InvalidRelativeFolderPath)?;
    let Some(relative_str) = relative.to_str() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    let validated = RelativeFolderPath::parse(relative_str)?;
    discovered.push(validated.as_str().to_owned());
    Ok(())
}

/// Deletes `path` if it exists on disk, ignoring missing files.
fn remove_file_if_exists(path: &Path) -> Result<(), CoreError> {
    if path.exists() {
        fs::remove_file(path)?;
    }
    Ok(())
}

/// Inspects direct children of `directory` to see whether any non-hidden `.nom` file exists.
fn scan_dir_for_any_nom(directory: &Path, pending: &mut Vec<PathBuf>) -> Result<bool, CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        if file_type.is_dir() {
            pending.push(entry.path());
        } else if file_type.is_file() && name_str.ends_with(NOM_EXTENSION) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Scans direct children of `directory`, recording non-hidden subdirectories into `discovered`.
fn scan_dir_for_folders(
    vault_root: &Path,
    directory: &Path,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<String>,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || !file_type.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        let entry_path = entry.path();
        record_discovered_folder(vault_root, &entry_path, discovered)?;
        pending.push(entry_path);
    }
    Ok(())
}

/// Verifies every descendant folder path under `old_folder` remains valid after rewriting to `new_folder`.
fn validate_descendant_folder_paths(
    existing_folders: &[String],
    old_folder: &str,
    new_folder: &str,
) -> Result<(), CoreError> {
    for folder in existing_folders {
        if let Some(rewritten) = rewrite_relative_path_prefix(folder, old_folder, new_folder) {
            let _ =
                RelativeFolderPath::parse(&rewritten).map_err(|_| CoreError::InvalidFolderName)?;
        }
    }
    Ok(())
}

/// Writes UTF-8 content to `target_path` via a temporary sibling file and atomic rename.
fn write_file_atomically(target_path: &Path, content: &str) -> Result<(), CoreError> {
    write_utf8_atomically(
        target_path,
        "stratomicon-tmp",
        ".nom",
        content,
        true,
        CoreError::InvalidRelativeNomPath,
    )
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;
    use crate::model::{BlockPayload, CalloutTone, NomBlock};

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("stratomicon-vault-{label}-{nanos}"))
    }

    #[test]
    fn starter_vault_seeds_documents_templates_interlinks_and_live_query_blocks() {
        let temp_vault = unique_temp_vault("seed");
        let service = VaultService::open(temp_vault.to_str().expect("utf8 path"), true)
            .expect("starter vault must open and seed");

        let snapshot = service.snapshot().expect("snapshot must succeed");
        assert!(snapshot.stats.document_count >= 6);
        assert!(snapshot.stats.template_count >= 2);
        assert!(snapshot.stats.link_count >= 5);
        assert_eq!(snapshot.stats.broken_link_count, 0);

        let welcome = service
            .get_document("doc-welcome")
            .expect("welcome document must exist");
        assert_eq!(welcome.title, "Welcome to Stratomicon");
        assert_eq!(welcome.relative_path, "Welcome to Stratomicon.nom");
        assert!(
            !welcome.raw_nom.contains("\n    title "),
            "canonical starter .nom files must not emit title directive"
        );
        assert!(!welcome.query_results.is_empty());
        assert!(
            welcome.query_results[0]
                .documents
                .iter()
                .any(|entry| entry.id == "doc-task-move-test"
                    && entry.title_plain == "Verify path-independent file move"),
            "open tasks query block must find the open starter task with filename title"
        );

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn end_to_end_template_create_edit_move_raw_nom_and_index_rebuild() {
        let temp_vault = unique_temp_vault("e2e");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        let created = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: Some("tasks/Ship SQLite rebuild.nom".into()),
                    template_id: Some("tpl-task".into()),
                    title: String::new(),
                },
                4,
            )
            .expect("creating from template must succeed");

        assert_eq!(created.document.template_id.as_deref(), Some("tpl-task"));
        assert_eq!(created.relative_path, "tasks/Ship SQLite rebuild.nom");
        assert_eq!(created.title, "Ship SQLite rebuild");
        assert!(created
            .outgoing_links
            .iter()
            .any(|link| link.target_document_id == "doc-core-design"
                && link.resolved
                && link.target_title_plain.as_deref() == Some("Core architecture")));

        let mut edited = created.document.clone();
        edited.blocks.push(NomBlock {
            id: "blk-extra".into(),
            payload: BlockPayload::Text {
                body: "References [[doc-welcome|Welcome]].".into(),
            },
        });
        let saved = service
            .save_document(&edited, 4)
            .expect("saving structured document must succeed");
        assert_eq!(saved.document.blocks.len(), edited.blocks.len());

        let moved = service
            .move_document(&saved.document.id, "archive/2026/Renamed Sprint Item.nom")
            .expect("moving .nom file must succeed");
        assert_eq!(moved.document.id, saved.document.id);
        assert_eq!(moved.relative_path, "archive/2026/Renamed Sprint Item.nom");
        assert_eq!(moved.title, "Renamed Sprint Item");
        assert!(!temp_vault.join("tasks/Ship SQLite rebuild.nom").exists());
        assert!(temp_vault
            .join("archive/2026/Renamed Sprint Item.nom")
            .exists());

        let core_design = service
            .get_document("doc-core-design")
            .expect("target document must exist");
        assert!(
            core_design.backlinks.iter().any(|backlink| {
                backlink.source_document_id == moved.document.id
                    && backlink.source_relative_path == "archive/2026/Renamed Sprint Item.nom"
                    && backlink.source_title_plain == "Renamed Sprint Item"
            }),
            "backlinks must survive file rename/move with updated path and filename title"
        );

        let updated_raw = moved.raw_nom.replace("Welcome", "Home");
        let saved_raw = service
            .save_raw_nom(&moved.document.id, &updated_raw, 4)
            .expect("raw .nom edit must succeed");
        assert!(saved_raw.raw_nom.contains("Home"));

        let stats_before = service.snapshot().expect("snapshot before rebuild").stats;
        let docs_before = service
            .list_documents(&DocumentFilter::default())
            .expect("docs before rebuild");
        let stats_after = service
            .rebuild_index()
            .expect("full delete-and-rebuild must succeed");
        assert_eq!(stats_after, stats_before);
        assert_eq!(
            service
                .list_documents(&DocumentFilter::default())
                .expect("docs after rebuild"),
            docs_before,
            "SQLite delete and rebuild must reproduce identical filename-derived titles"
        );

        let after_delete = service
            .delete_document(&moved.document.id)
            .expect("delete must succeed");
        assert_eq!(after_delete.document_count, stats_after.document_count - 1);
        assert!(matches!(
            service.get_document(&moved.document.id),
            Err(CoreError::DocumentNotFound)
        ));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn rename_document_updates_linked_document_titles_search_and_queries() {
        let temp_vault = unique_temp_vault("rename-links");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        let renamed_core = service
            .move_document("doc-core-design", "projects/System Architecture.nom")
            .expect("renaming target document must succeed");
        assert_eq!(renamed_core.document.id, "doc-core-design");
        assert_eq!(
            renamed_core.relative_path,
            "projects/System Architecture.nom"
        );
        assert_eq!(renamed_core.title, "System Architecture");

        let welcome = service
            .get_document("doc-welcome")
            .expect("welcome document must reload");
        assert!(
            welcome.outgoing_links.iter().any(|link| {
                link.target_document_id == "doc-core-design"
                    && link.resolved
                    && link.target_relative_path.as_deref()
                        == Some("projects/System Architecture.nom")
                    && link.target_title_plain.as_deref() == Some("System Architecture")
            }),
            "outgoing links in other documents must immediately resolve new filename title"
        );

        let renamed_task = service
            .move_document("doc-task-move-test", "tasks/Verify Rename Flow.nom")
            .expect("renaming task document must succeed");
        assert_eq!(renamed_task.title, "Verify Rename Flow");

        let refreshed_core = service
            .get_document("doc-core-design")
            .expect("core design must reload");
        assert!(
            refreshed_core.backlinks.iter().any(|backlink| {
                backlink.source_document_id == "doc-task-move-test"
                    && backlink.source_title_plain == "Verify Rename Flow"
            }),
            "backlinks must immediately reflect renamed source document filename"
        );

        let refreshed_welcome = service
            .get_document("doc-welcome")
            .expect("welcome must reload");
        assert!(
            refreshed_welcome.query_results.iter().any(|query| {
                query.documents.iter().any(|item| {
                    item.id == "doc-task-move-test" && item.title_plain == "Verify Rename Flow"
                })
            }),
            "query blocks must immediately return renamed document filename"
        );

        let search_renamed = service
            .list_documents(&DocumentFilter {
                search_query: Some("System Architecture".into()),
                ..DocumentFilter::default()
            })
            .expect("search by renamed filename must succeed");
        assert_eq!(search_renamed.len(), 1);
        assert_eq!(search_renamed[0].id, "doc-core-design");
        assert_eq!(search_renamed[0].title_plain, "System Architecture");

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn create_document_derives_readable_filename_from_title_when_path_is_omitted() {
        let temp_vault = unique_temp_vault("create-from-title");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), false)
            .expect("empty vault must open");

        let note = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: None,
                    template_id: None,
                    title: "  Meeting Notes (Q4)  ".into(),
                },
                4,
            )
            .expect("note without explicit path must derive readable filename");
        assert_eq!(note.relative_path, "Meeting Notes (Q4).nom");
        assert_eq!(note.title, "Meeting Notes (Q4)");

        let sanitized = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: None,
                    template_id: None,
                    title: "Plan: A/B *Draft*? <v1>".into(),
                },
                4,
            )
            .expect("forbidden filename characters must sanitize cleanly");
        assert_eq!(sanitized.relative_path, "Plan A B Draft v1.nom");
        assert_eq!(sanitized.title, "Plan A B Draft v1");

        let untitled = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: None,
                    template_id: None,
                    title: "   ...   ".into(),
                },
                4,
            )
            .expect("empty or dot-only title must fall back to Untitled");
        assert_eq!(untitled.relative_path, "Untitled.nom");
        assert_eq!(untitled.title, "Untitled");

        let template = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Template,
                    relative_path: None,
                    template_id: None,
                    title: "Weekly Review".into(),
                },
                4,
            )
            .expect("template without explicit path must place file under templates/");
        assert_eq!(template.relative_path, "templates/Weekly Review.nom");
        assert_eq!(template.title, "Weekly Review");

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn move_rejects_traversal_and_existing_target_paths() {
        let temp_vault = unique_temp_vault("move-guard");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        assert!(matches!(
            service.move_document("doc-task-move-test", "../escape.nom"),
            Err(CoreError::InvalidRelativeNomPath)
        ));
        assert!(matches!(
            service.move_document("doc-task-move-test", "tasks/bad*name.nom"),
            Err(CoreError::InvalidRelativeNomPath)
        ));
        assert!(matches!(
            service.move_document("doc-task-move-test", "Welcome to Stratomicon.nom"),
            Err(CoreError::TargetPathExists)
        ));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn save_raw_nom_rejects_mismatched_document_id() {
        let temp_vault = unique_temp_vault("raw-id-mismatch");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        let mismatched = "document \"doc-different\" {\n    kind \"note\"\n}\n";
        assert!(matches!(
            service.save_raw_nom("doc-welcome", mismatched, 4),
            Err(CoreError::DocumentIdMismatch)
        ));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn saving_template_does_not_modify_existing_documents_and_notes_edit_blocks_independently() {
        let temp_vault = unique_temp_vault("template-independence");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        let move_task_before = service
            .get_document("doc-task-move-test")
            .expect("linked task must load");
        let parser_task_before = service
            .get_document("doc-task-nom-parser")
            .expect("second linked task must load");

        let mut task_template = service
            .get_document("tpl-task")
            .expect("starter task template must exist")
            .document;
        task_template.blocks.swap(0, 2);
        task_template.blocks.insert(
            1,
            NomBlock {
                id: "blk-review".into(),
                payload: BlockPayload::Callout {
                    body: "Review before closing.".into(),
                    heading: "Quality gate".into(),
                    tone: CalloutTone::Warn,
                },
            },
        );

        let saved_template = service
            .save_document(&task_template, 4)
            .expect("saving updated template must succeed");
        assert_eq!(saved_template.document.blocks.len(), 4);

        // Existing notes created from tpl-task must remain completely unchanged.
        let move_task_after = service
            .get_document("doc-task-move-test")
            .expect("linked task must reload");
        assert_eq!(
            move_task_after.document, move_task_before.document,
            "saving template must not modify existing note blocks"
        );
        assert_eq!(move_task_after.raw_nom, move_task_before.raw_nom);

        let parser_task_after = service
            .get_document("doc-task-nom-parser")
            .expect("second linked task must reload");
        assert_eq!(
            parser_task_after.document, parser_task_before.document,
            "saving template must not modify second existing note"
        );

        // Raw .nom template edits must also leave existing notes untouched.
        let updated_template_raw = saved_template
            .raw_nom
            .replace("Quality gate", "Updated gate");
        service
            .save_raw_nom("tpl-task", &updated_template_raw, 4)
            .expect("saving raw template must succeed");
        assert_eq!(
            service
                .get_document("doc-task-move-test")
                .expect("note must still load")
                .document,
            move_task_before.document
        );

        // Individual notes can freely add, remove, and reorder blocks regardless of template.
        let mut independent_note = move_task_after.document;
        independent_note.blocks.remove(1);
        independent_note.blocks.swap(0, 1);
        independent_note.blocks.push(NomBlock {
            id: "blk-custom-note".into(),
            payload: BlockPayload::Text {
                body: "Independent note block.".into(),
            },
        });
        let saved_note = service
            .save_document(&independent_note, 4)
            .expect("note must save independent block structure");
        let saved_note_ids: Vec<&str> = saved_note
            .document
            .blocks
            .iter()
            .map(|block| block.id.as_str())
            .collect();
        assert_eq!(
            saved_note_ids,
            vec!["blk-notes", "blk-props", "blk-custom-note"]
        );

        // Rebuilding SQLite reproduces identical state from canonical .nom files.
        let stats_before = service.snapshot().expect("snapshot before rebuild").stats;
        let stats_after = service.rebuild_index().expect("rebuild must succeed");
        assert_eq!(stats_after, stats_before);
        assert_eq!(
            service
                .get_document("doc-task-move-test")
                .expect("reloaded note must match after rebuild")
                .document
                .blocks,
            saved_note.document.blocks
        );

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn create_folder_persists_empty_folders_and_blank_notes_start_empty() {
        let temp_vault = unique_temp_vault("folders-and-empty-files");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");

        let folders_after_create = service
            .create_folder("inbox/daily")
            .expect("creating nested folder must succeed");
        assert!(temp_vault.join("inbox/daily").is_dir());
        assert!(folders_after_create.contains(&"inbox".to_owned()));
        assert!(folders_after_create.contains(&"inbox/daily".to_owned()));
        assert!(!folders_after_create
            .iter()
            .any(|folder| folder.starts_with('.')));

        // Duplicate folder creation and traversal paths are rejected cleanly.
        assert!(matches!(
            service.create_folder("inbox/daily"),
            Err(CoreError::TargetPathExists)
        ));
        assert!(matches!(
            service.create_folder("../escape"),
            Err(CoreError::InvalidRelativeFolderPath)
        ));

        // Creating a blank note inside the new folder yields a valid empty .nom file (0 blocks).
        let empty_doc = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: Some("inbox/daily/untitled.nom".into()),
                    template_id: None,
                    title: "Untitled".into(),
                },
                4,
            )
            .expect("creating empty note in new folder must succeed");
        assert_eq!(empty_doc.relative_path, "inbox/daily/untitled.nom");
        assert!(
            empty_doc.document.blocks.is_empty(),
            "new empty note without template must start with zero blocks"
        );

        let snapshot = service.snapshot().expect("snapshot must list folders");
        assert!(snapshot.folders.contains(&"inbox/daily".to_owned()));

        // Rebuilding SQLite preserves empty document and folder listing.
        service.rebuild_index().expect("rebuild must succeed");
        assert!(service
            .get_document(&empty_doc.document.id)
            .expect("empty doc must reload after rebuild")
            .document
            .blocks
            .is_empty());
        assert!(service
            .list_folders()
            .expect("list_folders must succeed")
            .contains(&"inbox/daily".to_owned()));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    fn seed_folder_rename_fixture(
        service: &mut VaultService,
        temp_vault: &Path,
    ) -> (String, String) {
        let _ = service
            .create_folder("projects/q4")
            .expect("create nested folder");
        let _ = service
            .create_folder("projects-extra")
            .expect("create prefix-sibling folder");
        let _ = service
            .create_folder("empty-folder")
            .expect("create empty folder");
        fs::write(temp_vault.join("projects/q4/notes.txt"), "q4 raw text").expect("write raw file");
        fs::write(
            temp_vault.join("projects-extra/keep.txt"),
            "sibling raw text",
        )
        .expect("write sibling file");

        let nested_doc = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: Some("projects/q4/Plan.nom".into()),
                    template_id: None,
                    title: String::new(),
                },
                4,
            )
            .expect("create nested doc");
        let mut nested_with_link = nested_doc.document.clone();
        nested_with_link.blocks.push(NomBlock {
            id: "blk-link".into(),
            payload: BlockPayload::Text {
                body: "See [[doc-welcome|Welcome]].".into(),
            },
        });
        let _ = service
            .save_document(&nested_with_link, 4)
            .expect("save nested link");

        let sibling_doc = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: Some("projects-extra/Untouched.nom".into()),
                    template_id: None,
                    title: String::new(),
                },
                4,
            )
            .expect("create prefix sibling doc");
        (nested_doc.document.id, sibling_doc.document.id)
    }

    fn assert_nested_case_and_empty_folder_renames(
        service: &mut VaultService,
        nested_doc_id: &str,
    ) {
        let renamed_nested = service
            .rename_folder("initiatives/q4", "q4-final")
            .expect("renaming nested subfolder must succeed");
        assert_eq!(renamed_nested.new_relative_path, "initiatives/q4-final");
        assert_eq!(renamed_nested.moved_document_count, 1);

        let case_renamed = service
            .rename_folder("initiatives/q4-final", "Q4-Final")
            .expect("case-only folder rename must succeed");
        assert_eq!(case_renamed.new_relative_path, "initiatives/Q4-Final");
        assert_eq!(case_renamed.moved_document_count, 1);
        assert_eq!(
            service
                .get_document(nested_doc_id)
                .expect("nested doc after case rename")
                .relative_path,
            "initiatives/Q4-Final/Plan.nom"
        );

        let noop = service
            .rename_folder("initiatives/Q4-Final", "Q4-Final")
            .expect("no-op folder rename must succeed");
        assert_eq!(noop.moved_document_count, 0);

        let renamed_empty = service
            .rename_folder("empty-folder", "renamed-empty")
            .expect("empty folder rename must succeed");
        assert_eq!(renamed_empty.new_relative_path, "renamed-empty");
        assert_eq!(renamed_empty.moved_document_count, 0);
        assert!(service
            .list_folders()
            .expect("list_folders")
            .contains(&"renamed-empty".to_owned()));
    }

    #[test]
    fn rename_folder_updates_disk_sqlite_index_backlinks_and_preserves_rebuild_parity() {
        let temp_vault = unique_temp_vault("rename-folder-e2e");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), true)
            .expect("vault must open");
        let (nested_doc_id, sibling_doc_id) = seed_folder_rename_fixture(&mut service, &temp_vault);

        let renamed_root = service
            .rename_folder("projects", "initiatives")
            .expect("renaming root folder must succeed");
        assert_eq!(renamed_root.old_relative_path, "projects");
        assert_eq!(renamed_root.new_relative_path, "initiatives");
        assert_eq!(renamed_root.moved_document_count, 2);
        assert!(renamed_root.folders.contains(&"initiatives".to_owned()));
        assert!(renamed_root.folders.contains(&"initiatives/q4".to_owned()));
        assert!(!renamed_root.folders.contains(&"projects".to_owned()));
        assert!(!temp_vault.join("projects").exists());
        assert!(temp_vault
            .join("initiatives/Core architecture.nom")
            .is_file());
        assert!(temp_vault.join("initiatives/q4/Plan.nom").is_file());
        assert!(temp_vault.join("initiatives/q4/notes.txt").is_file());
        assert!(temp_vault.join("projects-extra/Untouched.nom").is_file());

        let reloaded_core = service
            .get_document("doc-core-design")
            .expect("doc-core-design must keep stable ID");
        assert_eq!(
            reloaded_core.relative_path,
            "initiatives/Core architecture.nom"
        );
        assert_eq!(reloaded_core.title, "Core architecture");
        assert_eq!(
            service
                .get_document(&sibling_doc_id)
                .expect("prefix sibling doc must remain untouched")
                .relative_path,
            "projects-extra/Untouched.nom"
        );

        let welcome = service
            .get_document("doc-welcome")
            .expect("welcome doc must reload");
        assert!(welcome.outgoing_links.iter().any(|link| {
            link.target_document_id == "doc-core-design"
                && link.target_relative_path.as_deref() == Some("initiatives/Core architecture.nom")
        }));
        assert!(welcome.backlinks.iter().any(|backlink| {
            backlink.source_document_id == nested_doc_id
                && backlink.source_relative_path == "initiatives/q4/Plan.nom"
        }));

        assert_nested_case_and_empty_folder_renames(&mut service, &nested_doc_id);

        let stats_before = service.snapshot().expect("snapshot before rebuild").stats;
        let docs_before = service
            .list_documents(&DocumentFilter::default())
            .expect("docs before rebuild");
        assert_eq!(
            service.rebuild_index().expect("rebuild must succeed"),
            stats_before
        );
        assert_eq!(
            service
                .list_documents(&DocumentFilter::default())
                .expect("docs after rebuild"),
            docs_before
        );

        let _ = fs::remove_dir_all(&temp_vault);
    }

    fn assert_invalid_folder_rename_inputs(service: &mut VaultService) {
        for unsafe_source in ["", "   ", "..", "../escape", ".stratomicon", ".hidden"] {
            assert!(
                matches!(
                    service.rename_folder(unsafe_source, "valid"),
                    Err(CoreError::InvalidRelativeFolderPath)
                ),
                "expected InvalidRelativeFolderPath for source `{unsafe_source}`"
            );
        }

        let oversized_name = "a".repeat(201);
        let invalid_names = [
            "",
            "   ",
            ".",
            "..",
            ".hidden",
            ".stratomicon",
            "trail.",
            "a/b",
            "a\\b",
            "a:b",
            "a*b",
            "a?b",
            "a\"b",
            "a<b",
            "a>b",
            "a|b",
            "a\0b",
            "a\nb",
            "a\u{202E}b",
            "CON",
            "nul",
            "COM1",
            "LPT9.txt",
            oversized_name.as_str(),
        ];
        for bad_name in invalid_names {
            assert!(
                matches!(
                    service.rename_folder("beta", bad_name),
                    Err(CoreError::InvalidFolderName)
                ),
                "expected InvalidFolderName for `{bad_name}`"
            );
        }
    }

    #[test]
    fn rename_folder_rejects_file_folder_and_case_collisions_invalid_names_and_path_overflow() {
        let temp_vault = unique_temp_vault("rename-folder-guards");
        let mut service = VaultService::open(temp_vault.to_str().expect("utf8 path"), false)
            .expect("empty vault must open");

        let _ = service.create_folder("alpha").expect("alpha folder");
        let _ = service.create_folder("beta").expect("beta folder");
        let _ = service
            .create_folder("nested/child")
            .expect("nested/child folder");
        let _ = service
            .create_folder("nested/Other")
            .expect("nested/Other folder");
        fs::write(temp_vault.join("README"), "root readme").expect("write README");
        fs::write(temp_vault.join("notes.txt"), "root notes").expect("write notes.txt");
        fs::write(temp_vault.join("nested/readme.txt"), "nested readme")
            .expect("write nested readme.txt");
        let _ = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: Some("Welcome.nom".into()),
                    template_id: None,
                    title: String::new(),
                },
                4,
            )
            .expect("create Welcome.nom");

        // Folder collisions (exact and case-insensitive).
        assert!(matches!(
            service.rename_folder("alpha", "beta"),
            Err(CoreError::FolderAlreadyExists)
        ));
        assert!(matches!(
            service.rename_folder("alpha", "BETA"),
            Err(CoreError::FolderAlreadyExists)
        ));
        assert!(matches!(
            service.rename_folder("nested/child", "other"),
            Err(CoreError::FolderAlreadyExists)
        ));

        // File collisions (extensionless, .txt, .nom, exact and case-insensitive).
        for colliding_file in ["README", "readme", "notes.txt", "NOTES.TXT", "Welcome.nom"] {
            assert!(
                matches!(
                    service.rename_folder("alpha", colliding_file),
                    Err(CoreError::TargetPathIsFile)
                ),
                "expected TargetPathIsFile for `{colliding_file}`"
            );
        }
        assert!(matches!(
            service.rename_folder("nested/child", "README.TXT"),
            Err(CoreError::TargetPathIsFile)
        ));

        // Folder named `Welcome` alongside `Welcome.nom` is distinct and allowed.
        let allowed = service
            .rename_folder("alpha", "Welcome")
            .expect("folder Welcome alongside Welcome.nom must succeed");
        assert_eq!(allowed.new_relative_path, "Welcome");

        // Missing folder and regular file passed as folder source.
        assert!(matches!(
            service.rename_folder("missing-folder", "valid"),
            Err(CoreError::FolderNotFound)
        ));
        assert!(matches!(
            service.rename_folder("README", "renamed-file"),
            Err(CoreError::InvalidRelativeFolderPath)
        ));

        assert_invalid_folder_rename_inputs(&mut service);

        // Descendant path overflow beyond MAX_RELATIVE_PATH_BYTES (1024) must fail before disk rename.
        let segment = "x".repeat(180);
        let deep_folder = format!("s/{segment}/{segment}/{segment}/{segment}/{segment}");
        let _ = service
            .create_folder(&deep_folder)
            .expect("create deep folder under 1024 bytes");
        let deep_doc_path = format!("{deep_folder}/Note.nom");
        let _ = service
            .create_document(
                &CreateDocumentRequest {
                    kind: DocumentKind::Note,
                    relative_path: Some(deep_doc_path),
                    template_id: None,
                    title: String::new(),
                },
                4,
            )
            .expect("create deep doc");
        let long_replacement = "y".repeat(180);
        assert!(matches!(
            service.rename_folder("s", &long_replacement),
            Err(CoreError::InvalidFolderName)
        ));
        assert!(
            temp_vault.join("s").is_dir(),
            "source folder must remain untouched when subtree overflow aborts pre-flight"
        );
        assert!(!temp_vault.join(&long_replacement).exists());

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[cfg(unix)]
    #[test]
    fn rename_folder_rejects_symlinks_for_source_ancestor_and_target() {
        use std::os::unix::fs::symlink;

        let workspace = unique_temp_vault("rename-folder-symlinks");
        let vault_dir = workspace.join("vault");
        let outside_dir = workspace.join("outside");
        fs::create_dir_all(vault_dir.join("real-folder")).expect("real folder");
        fs::create_dir_all(outside_dir.join("inside-outside")).expect("outside child");

        symlink(&outside_dir, vault_dir.join("linked-folder")).expect("symlink folder");
        symlink(
            outside_dir.join("inside-outside"),
            vault_dir.join("target-link"),
        )
        .expect("symlink target");

        let mut service =
            VaultService::open(vault_dir.to_str().expect("utf8 path"), false).expect("open vault");

        assert!(matches!(
            service.rename_folder("linked-folder", "escaped"),
            Err(CoreError::InvalidRelativeFolderPath)
        ));
        assert!(matches!(
            service.rename_folder("linked-folder/inside-outside", "renamed"),
            Err(CoreError::InvalidRelativeFolderPath)
        ));
        assert!(matches!(
            service.rename_folder("real-folder", "target-link"),
            Err(CoreError::InvalidRelativeFolderPath)
        ));
        assert!(vault_dir.join("real-folder").is_dir());

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn open_creates_internal_metadata_and_plugins_directories_and_rejects_non_directory_collisions()
    {
        let workspace = unique_temp_vault("internal-dirs");
        let fresh_vault = workspace.join("fresh");

        let service = VaultService::open(fresh_vault.to_str().expect("utf8 path"), false)
            .expect("open fresh empty vault");
        let internal_dir = fresh_vault.join(INTERNAL_METADATA_DIRECTORY);
        let plugins_dir = internal_dir.join(EXTERNAL_PLUGINS_SUBDIRECTORY);
        assert!(
            internal_dir.is_dir(),
            "vault open must create .stratomicon metadata directory"
        );
        assert!(
            plugins_dir.is_dir(),
            "vault open must create .stratomicon/plugins directory"
        );
        assert!(
            service.list_folders().expect("list folders").is_empty(),
            ".stratomicon and .stratomicon/plugins must remain hidden from user folders"
        );
        assert!(
            service.list_vault_files().expect("list files").is_empty(),
            ".stratomicon contents must remain hidden from user files"
        );
        drop(service);

        // Reopening preserves existing content inside .stratomicon/plugins/.
        let marker = plugins_dir.join("README.txt");
        fs::write(&marker, "keep").expect("write plugin marker");
        let _reopened = VaultService::open(fresh_vault.to_str().expect("utf8 path"), false)
            .expect("reopen vault with existing plugins directory");
        assert_eq!(
            fs::read_to_string(&marker).expect("marker must persist"),
            "keep"
        );

        // Regular file colliding with .stratomicon/plugins must be rejected cleanly.
        let file_collision_vault = workspace.join("file-collision");
        fs::create_dir_all(file_collision_vault.join(INTERNAL_METADATA_DIRECTORY))
            .expect("create metadata dir");
        fs::write(
            file_collision_vault
                .join(INTERNAL_METADATA_DIRECTORY)
                .join(EXTERNAL_PLUGINS_SUBDIRECTORY),
            "not-a-directory",
        )
        .expect("write colliding plugins file");
        assert!(
            matches!(
                VaultService::open(file_collision_vault.to_str().expect("utf8 path"), false),
                Err(CoreError::Io(_))
            ),
            "regular file at .stratomicon/plugins must be rejected"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let symlink_vault = workspace.join("symlink-collision");
            let outside_dir = workspace.join("outside-plugins");
            fs::create_dir_all(symlink_vault.join(INTERNAL_METADATA_DIRECTORY))
                .expect("create metadata dir");
            fs::create_dir_all(&outside_dir).expect("create outside dir");
            symlink(
                &outside_dir,
                symlink_vault
                    .join(INTERNAL_METADATA_DIRECTORY)
                    .join(EXTERNAL_PLUGINS_SUBDIRECTORY),
            )
            .expect("create plugins symlink");
            assert!(
                matches!(
                    VaultService::open(symlink_vault.to_str().expect("utf8 path"), false),
                    Err(CoreError::Io(_))
                ),
                "symlink at .stratomicon/plugins must be rejected"
            );
        }

        let _ = fs::remove_dir_all(&workspace);
    }
}
