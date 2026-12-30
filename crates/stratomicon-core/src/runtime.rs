// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure runtime state, descriptor types, and lexical path validation.

use crate::error::CoreError;

/// Canonical application name reported by the core runtime.
pub const APPLICATION_NAME: &str = "Stratomicon";

/// Crate version reported by the core runtime.
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Subdirectory inside `.stratomicon/` storing vault-local external plugins.
pub const EXTERNAL_PLUGINS_SUBDIRECTORY: &str = "plugins";

/// Subdirectory inside the per-vault device-local state directory storing local version history.
pub const HISTORY_SUBDIRECTORY: &str = "history";

/// Reserved vault-local metadata directory storing portable external plugins and optional `vault_shared` `config.nom`.
pub const INTERNAL_METADATA_DIRECTORY: &str = ".stratomicon";

/// Maximum permitted byte length for a relative `.nom` file path inside a vault.
pub const MAX_RELATIVE_PATH_BYTES: usize = 1024;

/// Maximum permitted byte length for a raw vault path input.
pub const MAX_VAULT_PATH_BYTES: usize = 4096;

/// Required file extension for canonical Stratomicon documents.
pub const NOM_EXTENSION: &str = ".nom";

/// Subdirectory inside the per-vault device-local state directory storing local sync state.
pub const SYNC_SUBDIRECTORY: &str = "sync";

/// Pure in-memory session state machine coordinating Stratomicon core metadata and single-vault lifecycle.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CoreSession {
    descriptor: RuntimeDescriptor,
    vault_epoch: u64,
    vault_path: Option<VaultPath>,
    vault_phase: CoreVaultPhase,
}

impl CoreSession {
    /// Creates a new core session in the specified runtime mode with no active vault.
    #[must_use]
    pub const fn new(mode: RuntimeMode) -> Self {
        Self {
            descriptor: RuntimeDescriptor::new(mode),
            vault_epoch: 0,
            vault_path: None,
            vault_phase: CoreVaultPhase::Closed,
        }
    }

    /// Clears a configured (unopened) vault path and returns to [`CoreVaultPhase::Closed`].
    pub fn clear_vault_path(&mut self) {
        self.vault_path = None;
        self.vault_phase = CoreVaultPhase::Closed;
    }

    /// Validates and stores a local vault path for the active session without opening disk resources.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the input fails path-safety or length checks.
    pub fn configure_vault_path(&mut self, raw_path: &str) -> Result<&VaultPath, CoreError> {
        let validated = VaultPath::parse(raw_path)?;
        let matches_open = self.vault_phase == CoreVaultPhase::Open
            && self.vault_path.as_ref() == Some(&validated);
        if !matches_open {
            self.vault_phase = CoreVaultPhase::PathConfigured;
        }
        Ok(self.vault_path.insert(validated))
    }

    /// Returns static metadata describing the active core runtime.
    #[must_use]
    pub const fn descriptor(&self) -> &RuntimeDescriptor {
        &self.descriptor
    }

    /// Returns the current health state of the core session.
    #[must_use]
    pub const fn health() -> RuntimeHealth {
        RuntimeHealth::Ready
    }

    /// Transitions an open vault to [`CoreVaultPhase::Closed`] and advances `vault_epoch`.
    pub fn mark_vault_closed(&mut self) {
        self.vault_path = None;
        self.vault_phase = CoreVaultPhase::Closed;
        self.vault_epoch = self.vault_epoch.saturating_add(1);
    }

    /// Transitions the session to [`CoreVaultPhase::Open`] for `vault_path` and advances `vault_epoch`.
    pub fn mark_vault_open(&mut self, vault_path: VaultPath) {
        self.vault_path = Some(vault_path);
        self.vault_phase = CoreVaultPhase::Open;
        self.vault_epoch = self.vault_epoch.saturating_add(1);
    }

    /// Returns the monotonic vault lifecycle epoch counter.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_epoch
    }

    /// Returns the configured or active vault path when present.
    #[must_use]
    pub const fn vault_path(&self) -> Option<&VaultPath> {
        self.vault_path.as_ref()
    }

    /// Returns the explicit lifecycle phase of the single-vault state machine.
    #[must_use]
    pub const fn vault_phase(&self) -> CoreVaultPhase {
        self.vault_phase
    }
}

/// Represents the explicit vault lifecycle phase inside `stratomicon-core`'s single-vault state machine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CoreVaultPhase {
    /// No vault is open and no target vault path is configured.
    Closed,
    /// One active vault is open together with its `SQLite` index and external plugins.
    Open,
    /// A target vault path was validated and stored without opening disk resources yet.
    PathConfigured,
}

impl CoreVaultPhase {
    /// Returns the canonical lowercase state identifier for transport serialization.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::Open => "open",
            Self::PathConfigured => "path_configured",
        }
    }
}

/// Validated, normalized relative path pointing to a folder inside a vault.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct RelativeFolderPath {
    normalized: String,
}

impl RelativeFolderPath {
    /// Returns the normalized relative folder path using forward slashes.
    #[must_use]
    pub fn as_str(&self) -> &str {
        self.normalized.as_str()
    }

    /// Validates and normalizes a relative vault folder path without performing filesystem I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeFolderPath`] when the path is empty, absolute,
    /// contains traversal or hidden segments, or exceeds [`MAX_RELATIVE_PATH_BYTES`].
    pub fn parse(raw_path: &str) -> Result<Self, CoreError> {
        if raw_path.len() > MAX_RELATIVE_PATH_BYTES || raw_path.as_bytes().contains(&0) {
            return Err(CoreError::InvalidRelativeFolderPath);
        }

        let trimmed = raw_path.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('/')
            || trimmed.starts_with('\\')
            || trimmed.contains(':')
        {
            return Err(CoreError::InvalidRelativeFolderPath);
        }

        let (normalized, _) =
            normalize_relative_segments(trimmed, || CoreError::InvalidRelativeFolderPath)?;
        Ok(Self { normalized })
    }
}

/// Validated, normalized relative path pointing to a `.nom` file inside a vault.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct RelativeNomPath {
    normalized: String,
}

impl RelativeNomPath {
    /// Returns the normalized relative path string using forward slashes.
    #[must_use]
    pub fn as_str(&self) -> &str {
        self.normalized.as_str()
    }

    /// Validates and normalizes a relative `.nom` path without performing filesystem I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeNomPath`] when the path is empty, absolute,
    /// contains traversal or hidden metadata segments, exceeds [`MAX_RELATIVE_PATH_BYTES`],
    /// or does not end with `.nom`.
    pub fn parse(raw_path: &str) -> Result<Self, CoreError> {
        if raw_path.len() > MAX_RELATIVE_PATH_BYTES || raw_path.as_bytes().contains(&0) {
            return Err(CoreError::InvalidRelativeNomPath);
        }

        let trimmed = raw_path.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('/')
            || trimmed.starts_with('\\')
            || trimmed.ends_with('/')
            || trimmed.ends_with('\\')
            || trimmed.contains(':')
        {
            return Err(CoreError::InvalidRelativeNomPath);
        }

        let (normalized, last_segment) =
            normalize_relative_segments(trimmed, || CoreError::InvalidRelativeNomPath)?;
        let Some(stem) = strip_nom_extension(last_segment) else {
            return Err(CoreError::InvalidRelativeNomPath);
        };
        if stem.trim().is_empty() {
            return Err(CoreError::InvalidRelativeNomPath);
        }
        Ok(Self { normalized })
    }

    /// Returns the document title derived from the `.nom` filename stem (segment after final `/`, minus `.nom`).
    #[must_use]
    pub fn title(&self) -> &str {
        let file_name = self
            .normalized
            .rsplit('/')
            .next()
            .unwrap_or(self.normalized.as_str());
        strip_nom_extension(file_name).unwrap_or(file_name)
    }
}

/// Validated, normalized relative path pointing to any non-hidden file inside a vault.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct RelativeVaultPath {
    normalized: String,
}

impl RelativeVaultPath {
    /// Returns the normalized relative file path using forward slashes.
    #[must_use]
    pub fn as_str(&self) -> &str {
        self.normalized.as_str()
    }

    /// Validates and normalizes a relative vault file path without performing filesystem I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeVaultPath`] when the path is empty, absolute,
    /// contains traversal or hidden segments, or exceeds [`MAX_RELATIVE_PATH_BYTES`].
    pub fn parse(raw_path: &str) -> Result<Self, CoreError> {
        if raw_path.len() > MAX_RELATIVE_PATH_BYTES || raw_path.as_bytes().contains(&0) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }

        let trimmed = raw_path.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('/')
            || trimmed.starts_with('\\')
            || trimmed.ends_with('/')
            || trimmed.ends_with('\\')
            || trimmed.contains(':')
        {
            return Err(CoreError::InvalidRelativeVaultPath);
        }

        let (normalized, _) =
            normalize_relative_segments(trimmed, || CoreError::InvalidRelativeVaultPath)?;
        Ok(Self { normalized })
    }
}

/// Describes static identity and operating mode of the core engine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RuntimeDescriptor {
    application_name: &'static str,
    core_version: &'static str,
    mode: RuntimeMode,
}

impl RuntimeDescriptor {
    /// Creates a descriptor for the given runtime mode.
    #[must_use]
    pub const fn new(mode: RuntimeMode) -> Self {
        Self {
            application_name: APPLICATION_NAME,
            core_version: CORE_VERSION,
            mode,
        }
    }

    /// Returns the canonical application name.
    #[must_use]
    pub const fn application_name(&self) -> &'static str {
        self.application_name
    }

    /// Returns the core crate version string.
    #[must_use]
    pub const fn core_version(&self) -> &'static str {
        self.core_version
    }

    /// Returns the runtime execution mode.
    #[must_use]
    pub const fn mode(&self) -> RuntimeMode {
        self.mode
    }
}

/// Represents the health state reported by `stratomicon-core`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuntimeHealth {
    /// Core runtime is initialized and ready to handle requests.
    Ready,
}

impl RuntimeHealth {
    /// Returns the canonical lowercase status identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
        }
    }
}

/// Identifies the active runtime profile of the core engine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuntimeMode {
    /// Local-first vault runtime hosting `.nom` files and the disposable `SQLite` index.
    LocalVault,
}

impl RuntimeMode {
    /// Returns the canonical lowercase mode identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LocalVault => "local_vault",
        }
    }
}

/// Validated, normalized vault path with traversal and control-character checks applied.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultPath {
    normalized: String,
}

impl VaultPath {
    /// Returns the normalized path string.
    #[must_use]
    pub fn as_str(&self) -> &str {
        self.normalized.as_str()
    }

    /// Validates and normalizes a raw vault path string without performing filesystem I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the input is empty, exceeds [`MAX_VAULT_PATH_BYTES`],
    /// contains null bytes, or contains forbidden path segments.
    pub fn parse(raw_path: &str) -> Result<Self, CoreError> {
        if raw_path.len() > MAX_VAULT_PATH_BYTES {
            return Err(CoreError::VaultPathTooLong {
                length: raw_path.len(),
                max_length: MAX_VAULT_PATH_BYTES,
            });
        }
        if raw_path.as_bytes().contains(&0) {
            return Err(CoreError::NullByteInVaultPath);
        }

        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err(CoreError::EmptyVaultPath);
        }

        let normalized = normalize_validated_path(trimmed)?;
        Ok(Self { normalized })
    }
}

/// Strips an ASCII case-insensitive `.nom` extension from `file_name`, returning the filename stem.
#[must_use]
pub(crate) fn strip_nom_extension(file_name: &str) -> Option<&str> {
    let split = file_name.len().checked_sub(NOM_EXTENSION.len())?;
    if !file_name.is_char_boundary(split) {
        return None;
    }
    let (stem, extension) = file_name.split_at(split);
    extension
        .eq_ignore_ascii_case(NOM_EXTENSION)
        .then_some(stem)
}

/// Splits `<drive>:\...` or `<drive>:/...` into `("<drive>:", rest)`.
fn extract_windows_drive_root(raw: &str) -> Option<(&str, &str)> {
    let bytes = raw.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        Some((&raw[..2], &raw[3..]))
    } else {
        None
    }
}

/// Returns true when the leading separator run mixes `/` and `\`.
fn has_mixed_leading_separators(trimmed: &str) -> bool {
    let mut saw_forward = false;
    let mut saw_backward = false;
    for byte in trimmed.bytes() {
        match byte {
            b'/' => saw_forward = true,
            b'\\' => saw_backward = true,
            _ => break,
        }
    }
    saw_forward && saw_backward
}

/// Returns true when `segment` is a valid non-hidden relative vault path segment.
fn is_valid_relative_segment(segment: &str) -> bool {
    segment != INTERNAL_METADATA_DIRECTORY
        && stratomicon_library::is_valid_relative_path_segment(segment)
}

/// Returns true when `segment` is a safe UNC host segment that cannot synthesize a Windows
/// device/verbatim namespace or carry invalid host characters.
fn is_valid_unc_server_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "?"
        && segment != "."
        && !segment.chars().any(|character| {
            character.is_whitespace()
                || matches!(character, '?' | '*' | ':' | '"' | '<' | '>' | '|')
        })
}

/// Returns true when `trimmed` targets the Windows device namespace (`\\.\...`, `//./...`, or mixed).
fn is_windows_device_namespace_prefix(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    if bytes.len() < 3 {
        return false;
    }
    let has_prefix_slashes = matches!(bytes[0], b'\\' | b'/') && matches!(bytes[1], b'\\' | b'/');
    has_prefix_slashes && bytes[2] == b'.' && (bytes.len() == 3 || matches!(bytes[3], b'\\' | b'/'))
}

/// Returns true when `trimmed` begins with a Windows drive-relative prefix (`C:`, `C:..`, `C:rel`).
fn is_windows_drive_relative_prefix(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Normalizes and validates slash-separated segments of a relative vault path, returning the
/// normalized path and final segment slice.
fn normalize_relative_segments(
    trimmed: &str,
    invalid_error: impl Fn() -> CoreError,
) -> Result<(String, &str), CoreError> {
    let mut normalized = String::with_capacity(trimmed.len());
    let mut last_segment: Option<&str> = None;

    for segment in trimmed.split(['/', '\\']) {
        if segment.is_empty() {
            continue;
        }
        if !is_valid_relative_segment(segment) {
            return Err(invalid_error());
        }
        if last_segment.is_some() {
            normalized.push('/');
        }
        normalized.push_str(segment);
        last_segment = Some(segment);
    }

    let Some(final_segment) = last_segment else {
        return Err(invalid_error());
    };
    Ok((normalized, final_segment))
}

/// Normalizes UNC host, share, and optional subdirectories into `//server/share[/...]`.
fn normalize_unc_segments(raw: &str) -> Result<String, CoreError> {
    if raw.starts_with(['/', '\\']) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    let mut normalized = String::with_capacity(raw.len().saturating_add(2));
    normalized.push_str("//");
    let mut segment_count: usize = 0;

    for segment in raw.split(['/', '\\']) {
        if segment.is_empty() {
            continue;
        }
        validate_segment(segment)?;
        if segment_count == 0 && !is_valid_unc_server_segment(segment) {
            return Err(CoreError::InvalidVaultPathSegment);
        }
        if segment_count > 0 {
            normalized.push('/');
        }
        normalized.push_str(segment);
        segment_count += 1;
    }

    if segment_count < 2 || normalized.starts_with("//?/") || normalized.starts_with("//./") {
        return Err(CoreError::InvalidVaultPathSegment);
    }

    Ok(normalized)
}

/// Normalizes a trimmed path string while rejecting traversal, device namespace, malformed
/// verbatim prefixes, drive-relative paths, and control-byte segments.
fn normalize_validated_path(trimmed: &str) -> Result<String, CoreError> {
    if has_mixed_leading_separators(trimmed) || is_windows_device_namespace_prefix(trimmed) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    if let Some(verbatim_rest) = strip_windows_verbatim_prefix(trimmed) {
        let rest_bytes = verbatim_rest.as_bytes();
        if rest_bytes.len() >= 4
            && rest_bytes[..3].eq_ignore_ascii_case(b"UNC")
            && matches!(rest_bytes[3], b'\\' | b'/')
        {
            return normalize_unc_segments(&verbatim_rest[4..]);
        }
        if let Some((drive, rest)) = extract_windows_drive_root(verbatim_rest) {
            return normalize_windows_drive_segments(drive, rest);
        }
        return Err(CoreError::InvalidVaultPathSegment);
    }
    if let Some(unc_rest) = trimmed.strip_prefix(r"\\") {
        return normalize_unc_segments(unc_rest);
    }
    if let Some(unc_rest) = trimmed.strip_prefix("//") {
        if !unc_rest.starts_with('/') {
            return normalize_unc_segments(unc_rest);
        }
    }
    if trimmed.starts_with('\\') {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    if let Some((drive, rest)) = extract_windows_drive_root(trimmed) {
        return normalize_windows_drive_segments(drive, rest);
    }
    if is_windows_drive_relative_prefix(trimmed) {
        return Err(CoreError::InvalidVaultPathSegment);
    }

    let has_posix_root = trimmed.starts_with('/');
    let mut normalized = String::with_capacity(trimmed.len());
    let mut segment_count: usize = 0;

    if has_posix_root {
        normalized.push('/');
    }

    for segment in trimmed.split(['/', '\\']) {
        if segment.is_empty() {
            continue;
        }
        validate_segment(segment)?;
        if segment_count > 0 {
            normalized.push('/');
        }
        normalized.push_str(segment);
        segment_count += 1;
    }

    if segment_count == 0 {
        return Err(CoreError::InvalidVaultPathSegment);
    }

    Ok(normalized)
}

/// Normalizes a Windows drive-rooted path, preserving trailing `/` on bare drive roots (`C:/`).
fn normalize_windows_drive_segments(drive: &str, rest: &str) -> Result<String, CoreError> {
    let mut normalized =
        String::with_capacity(drive.len().saturating_add(rest.len()).saturating_add(1));
    normalized.push_str(drive);
    normalized.push('/');
    let mut segment_count: usize = 0;

    for segment in rest.split(['/', '\\']) {
        if segment.is_empty() {
            continue;
        }
        validate_segment(segment)?;
        if segment_count > 0 {
            normalized.push('/');
        }
        normalized.push_str(segment);
        segment_count += 1;
    }

    Ok(normalized)
}

/// Strips a Windows verbatim prefix (`\\?\` or `//?/`, or bare `\\?` / `//?`).
fn strip_windows_verbatim_prefix(trimmed: &str) -> Option<&str> {
    let bytes = trimmed.as_bytes();
    if bytes.len() < 3 {
        return None;
    }
    let has_prefix_slashes = matches!(bytes[0], b'\\' | b'/') && matches!(bytes[1], b'\\' | b'/');
    if !has_prefix_slashes || bytes[2] != b'?' {
        return None;
    }
    if bytes.len() == 3 {
        return Some("");
    }
    matches!(bytes[3], b'\\' | b'/').then(|| &trimmed[4..])
}

/// Validates a single non-empty path segment against leading/trailing whitespace, traversal,
/// control characters, and `BiDi` overrides.
fn validate_segment(segment: &str) -> Result<(), CoreError> {
    if segment.trim() != segment || segment == "." || segment == ".." {
        return Err(CoreError::InvalidVaultPathSegment);
    }

    if segment
        .chars()
        .any(stratomicon_library::is_forbidden_control_or_bidi)
    {
        return Err(CoreError::InvalidVaultPathSegment);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_descriptor_and_enums_expose_expected_metadata() {
        let session = CoreSession::new(RuntimeMode::LocalVault);
        let descriptor = session.descriptor();

        assert_eq!(descriptor.application_name(), "Stratomicon");
        assert_eq!(descriptor.core_version(), env!("CARGO_PKG_VERSION"));
        assert_eq!(descriptor.mode(), RuntimeMode::LocalVault);
        assert_eq!(descriptor.mode().as_str(), "local_vault");
        assert_eq!(CoreSession::health(), RuntimeHealth::Ready);
        assert_eq!(CoreSession::health().as_str(), "ready");
        assert!(session.vault_path().is_none());
    }

    #[test]
    fn vault_path_accepts_posix_and_windows_paths_and_normalizes_separators() {
        let cases = [
            ("/home/stefan/vault", "/home/stefan/vault"),
            ("  /home/stefan/vault/  ", "/home/stefan/vault"),
            ("/home//stefan///notes/", "/home/stefan/notes"),
            ("vaults/personal", "vaults/personal"),
            ("C:\\Users\\Stefan\\Vault\\", "C:/Users/Stefan/Vault"),
            (
                "C:\\Users\\\\Stefan\\Sub\\Vault",
                "C:/Users/Stefan/Sub/Vault",
            ),
            (r"\\?\C:\Users\Alice\Vault", "C:/Users/Alice/Vault"),
            ("//?/C:/Users/Alice/Vault/", "C:/Users/Alice/Vault"),
            (r"\\?\C:\", "C:/"),
            ("//?/C:/", "C:/"),
            (
                r"\\?\UNC\fileserver\share\vault",
                "//fileserver/share/vault",
            ),
            (
                r"\\?\unc\fileserver\share\vault\",
                "//fileserver/share/vault",
            ),
            (r"\\fileserver\share\vault", "//fileserver/share/vault"),
            ("//fileserver/share/vault", "//fileserver/share/vault"),
            (r"C:\", "C:/"),
            ("C:/", "C:/"),
        ];

        for (input, expected) in cases {
            let parsed = VaultPath::parse(input);
            assert_eq!(
                parsed.as_ref().map(VaultPath::as_str).ok(),
                Some(expected),
                "expected valid normalization for `{input}`"
            );
            let reparsed = VaultPath::parse(expected);
            assert_eq!(
                reparsed.as_ref().map(VaultPath::as_str).ok(),
                Some(expected),
                "VaultPath::parse must be idempotent for `{expected}`"
            );
        }
    }

    #[test]
    fn vault_path_rejects_empty_and_whitespace_inputs() {
        let cases = ["", " ", "\t\r\n", "   "];
        for input in cases {
            assert!(
                matches!(VaultPath::parse(input), Err(CoreError::EmptyVaultPath)),
                "expected EmptyVaultPath for `{input:?}`"
            );
        }
    }

    #[test]
    fn vault_path_rejects_traversal_root_only_null_and_control_bytes() {
        let invalid_segments = [
            ".",
            "..",
            "/home/./vault",
            "/home/../etc",
            "vault/..",
            "vault\\..\\secret",
            "/",
            "///",
            "\\",
            "\\\\",
            r"\\?\",
            "//?/",
            r"\\?",
            r"\\?\C:",
            r"\\?\Volume{1234}\vault",
            r"\\.\pipe\test",
            "//./pipe/test",
            r"\\.\C:\Vault",
            r"\\?\UNC\onlyhost",
            r"\\onlyhost",
            "/home/stefan/bad\nname",
            "/home/stefan/bad\tname",
            "/home/stefan/bad\x7fname",
        ];

        for input in invalid_segments {
            assert!(
                matches!(
                    VaultPath::parse(input),
                    Err(CoreError::InvalidVaultPathSegment)
                ),
                "expected InvalidVaultPathSegment for `{input:?}`"
            );
        }

        let null_inputs = ["\0", "/home/stefan/\0vault", "vault\0"];
        for input in null_inputs {
            assert!(
                matches!(VaultPath::parse(input), Err(CoreError::NullByteInVaultPath)),
                "expected NullByteInVaultPath for `{input:?}`"
            );
        }
    }

    #[test]
    fn vault_path_enforces_exact_length_bounds() {
        let prefix = "/";
        let body_minus_one = "a".repeat(MAX_VAULT_PATH_BYTES - 2);
        let body_exact = "a".repeat(MAX_VAULT_PATH_BYTES - 1);
        let body_plus_one = "a".repeat(MAX_VAULT_PATH_BYTES);

        let path_n_minus_one = format!("{prefix}{body_minus_one}");
        let path_n = format!("{prefix}{body_exact}");
        let path_n_plus_one = format!("{prefix}{body_plus_one}");

        assert!(
            VaultPath::parse(&path_n_minus_one).is_ok(),
            "N-1 length path must succeed"
        );
        assert!(
            VaultPath::parse(&path_n).is_ok(),
            "N length path must succeed"
        );
        assert!(
            matches!(
                VaultPath::parse(&path_n_plus_one),
                Err(CoreError::VaultPathTooLong {
                    length,
                    max_length
                }) if length == MAX_VAULT_PATH_BYTES + 1 && max_length == MAX_VAULT_PATH_BYTES
            ),
            "N+1 length path must fail before allocation"
        );
    }

    #[test]
    fn core_session_updates_and_preserves_vault_path_on_error() {
        let mut session = CoreSession::new(RuntimeMode::LocalVault);

        let first = session.configure_vault_path("/home/stefan/notes/");
        assert_eq!(
            first.map(VaultPath::as_str).ok(),
            Some("/home/stefan/notes"),
            "valid path must configure session"
        );

        let rejected = session.configure_vault_path("/home/../secrets");
        assert!(
            matches!(rejected, Err(CoreError::InvalidVaultPathSegment)),
            "invalid update must fail"
        );
        assert_eq!(
            session.vault_path().map(VaultPath::as_str),
            Some("/home/stefan/notes"),
            "failed update must preserve previous valid vault path"
        );
    }

    #[test]
    fn relative_nom_path_accepts_safe_paths_and_rejects_unsafe_variants() {
        let valid_cases = [
            ("welcome.nom", "welcome.nom", "welcome"),
            (
                "Welcome to Stratomicon.nom",
                "Welcome to Stratomicon.nom",
                "Welcome to Stratomicon",
            ),
            (
                "projects/Meeting (Q4).nom",
                "projects/Meeting (Q4).nom",
                "Meeting (Q4)",
            ),
            (
                "projects/Übersicht & Notes [2026].nom",
                "projects/Übersicht & Notes [2026].nom",
                "Übersicht & Notes [2026]",
            ),
            ("projects/alpha.nom", "projects/alpha.nom", "alpha"),
            (
                "tasks\\nested\\item-1.nom",
                "tasks/nested/item-1.nom",
                "item-1",
            ),
            ("  notes//daily.nom  ", "notes/daily.nom", "daily"),
            ("notes/UPPER.NOM", "notes/UPPER.NOM", "UPPER"),
            ("Mixed.Nom", "Mixed.Nom", "Mixed"),
        ];
        for (input, expected, expected_title) in valid_cases {
            let parsed = RelativeNomPath::parse(input);
            assert_eq!(
                parsed.as_ref().map(RelativeNomPath::as_str).ok(),
                Some(expected),
                "expected valid relative path for `{input}`"
            );
            assert_eq!(
                parsed.as_ref().map(RelativeNomPath::title).ok(),
                Some(expected_title),
                "expected derived title stem for `{input}`"
            );
        }

        let invalid_cases = [
            "",
            "   ",
            ".nom",
            "   .nom",
            "notes/.nom",
            "notes/   .nom",
            "notes/   /file.nom",
            "readme.md",
            "/etc/passwd.nom",
            "\\windows\\note.nom",
            "C:/vault/note.nom",
            "../escape.nom",
            "notes/../escape.nom",
            "notes/./same.nom",
            ".stratomicon/index.nom",
            ".hidden/note.nom",
            "notes/bad\0name.nom",
            "notes/bad\nname.nom",
            "notes/trailing.nom/",
            "bad*star.nom",
            "bad?question.nom",
            "bad\"quote.nom",
            "bad<lt.nom",
            "bad>gt.nom",
            "bad|pipe.nom",
            "dir*bad/note.nom",
        ];
        for input in invalid_cases {
            assert!(
                matches!(
                    RelativeNomPath::parse(input),
                    Err(CoreError::InvalidRelativeNomPath)
                ),
                "expected InvalidRelativeNomPath for `{input:?}`"
            );
        }

        let exact_body = format!("{}.nom", "a".repeat(MAX_RELATIVE_PATH_BYTES - 4));
        let over_body = format!("{}.nom", "a".repeat(MAX_RELATIVE_PATH_BYTES - 3));
        assert!(RelativeNomPath::parse(&exact_body).is_ok());
        assert!(matches!(
            RelativeNomPath::parse(&over_body),
            Err(CoreError::InvalidRelativeNomPath)
        ));
    }

    #[test]
    fn relative_folder_path_accepts_safe_paths_and_rejects_unsafe_variants() {
        let valid_cases = [
            ("inbox", "inbox"),
            ("projects/q4", "projects/q4"),
            ("Meeting Notes (Q4)", "Meeting Notes (Q4)"),
            ("tasks\\nested\\sprint-1", "tasks/nested/sprint-1"),
            ("  notes//daily/  ", "notes/daily"),
        ];
        for (input, expected) in valid_cases {
            let parsed = RelativeFolderPath::parse(input);
            assert_eq!(
                parsed.as_ref().map(RelativeFolderPath::as_str).ok(),
                Some(expected),
                "expected valid folder path for `{input}`"
            );
        }

        let invalid_cases = [
            "",
            "   ",
            "/",
            "\\",
            "/etc/folder",
            "\\windows\\folder",
            "C:/vault/folder",
            "..",
            ".",
            "../escape",
            "notes/../escape",
            "notes/./same",
            ".stratomicon",
            ".stratomicon/sub",
            ".hidden",
            "notes/.hidden",
            "notes/   /sub",
            "notes/bad\0folder",
            "notes/bad\nfolder",
            "bad*folder",
            "bad?folder",
            "bad\"folder",
            "bad<folder",
            "bad>folder",
            "bad|folder",
        ];
        for input in invalid_cases {
            assert!(
                matches!(
                    RelativeFolderPath::parse(input),
                    Err(CoreError::InvalidRelativeFolderPath)
                ),
                "expected InvalidRelativeFolderPath for `{input:?}`"
            );
        }

        for unsafe_vault_path in [
            "docs/bad*file.txt",
            "docs/bad?file.txt",
            "docs/bad\"file.txt",
            "docs/bad<file.txt",
            "docs/bad>file.txt",
            "docs/bad|file.txt",
            "docs/   /file.txt",
        ] {
            assert!(
                matches!(
                    RelativeVaultPath::parse(unsafe_vault_path),
                    Err(CoreError::InvalidRelativeVaultPath)
                ),
                "expected InvalidRelativeVaultPath for `{unsafe_vault_path:?}`"
            );
        }

        let path_n_minus_one = "a".repeat(MAX_RELATIVE_PATH_BYTES - 1);
        let path_n = "a".repeat(MAX_RELATIVE_PATH_BYTES);
        let path_n_plus_one = "a".repeat(MAX_RELATIVE_PATH_BYTES + 1);
        assert!(RelativeFolderPath::parse(&path_n_minus_one).is_ok());
        assert!(RelativeFolderPath::parse(&path_n).is_ok());
        assert!(matches!(
            RelativeFolderPath::parse(&path_n_plus_one),
            Err(CoreError::InvalidRelativeFolderPath)
        ));
    }

    #[test]
    fn paths_reject_c1_controls_and_unicode_bidi_overrides() {
        let forbidden_tokens = [
            "\u{0080}", "\u{0085}", "\u{009B}", "\u{061C}", "\u{200E}", "\u{200F}", "\u{202E}",
            "\u{2066}", "\u{2069}",
        ];
        for token in forbidden_tokens {
            let vault_input = format!("/tmp/vault{token}dir");
            assert!(
                matches!(
                    VaultPath::parse(&vault_input),
                    Err(CoreError::InvalidVaultPathSegment)
                ),
                "VaultPath must reject `{vault_input:?}`"
            );

            let nom_input = format!("notes/doc{token}.nom");
            assert!(
                matches!(
                    RelativeNomPath::parse(&nom_input),
                    Err(CoreError::InvalidRelativeNomPath)
                ),
                "RelativeNomPath must reject `{nom_input:?}`"
            );

            let vault_file_input = format!("assets/file{token}.txt");
            assert!(
                matches!(
                    RelativeVaultPath::parse(&vault_file_input),
                    Err(CoreError::InvalidRelativeVaultPath)
                ),
                "RelativeVaultPath must reject `{vault_file_input:?}`"
            );

            let folder_input = format!("projects/sub{token}dir");
            assert!(
                matches!(
                    RelativeFolderPath::parse(&folder_input),
                    Err(CoreError::InvalidRelativeFolderPath)
                ),
                "RelativeFolderPath must reject `{folder_input:?}`"
            );
        }
    }

    #[test]
    fn vault_path_rejects_unc_synthesized_verbatim_prefix() {
        for raw in [
            r"\\?\UNC\?\Volume{1234}\vault",
            "//?/UNC/?/Volume{1234}/vault",
            r"\\?\UNC\?\GLOBALROOT\Device\HarddiskVolume1\vault",
            r"\\?\UNC\?\pipe\test",
            r"\\?\UNC\?\C:\Users\Alice\Vault",
            r"\\?\UNC\host?\share",
            r"\\?\UNC\host:80\share",
            r"\\host*\share",
            r"//??/share",
        ] {
            assert!(
                matches!(
                    VaultPath::parse(raw),
                    Err(CoreError::InvalidVaultPathSegment)
                ),
                "expected InvalidVaultPathSegment for `{raw}`"
            );
        }
    }

    #[test]
    fn vault_path_rejects_windows_drive_relative_paths_and_traversal() {
        for raw in [
            "C:",
            "C:.",
            "C:..",
            "C:../secret",
            r"C:..\secret",
            "C:./vault",
            "C:relative",
            "d:../other",
        ] {
            assert!(
                matches!(
                    VaultPath::parse(raw),
                    Err(CoreError::InvalidVaultPathSegment)
                ),
                "expected InvalidVaultPathSegment for drive-relative path `{raw}`"
            );
        }
    }

    #[test]
    fn vault_path_rejects_mixed_slash_prefixes_nt_namespace_and_single_leading_backslash() {
        for raw in [
            r"\/?\Volume{1234}\vault",
            r"/\?\Volume{1234}\vault",
            r"//\?\Volume{1234}\vault",
            r"///\?\Volume{1234}\vault",
            r"\/.\pipe\test",
            r"/\.\pipe\test",
            r"\??\pipe\test",
            r"\??\C:\Users\Alice\Vault",
            r"\Users\Alice\Vault",
            r"\C:\Users\Alice\Vault",
            r"\/server\share\vault",
            r"/\server\share\vault",
        ] {
            assert!(
                matches!(
                    VaultPath::parse(raw),
                    Err(CoreError::InvalidVaultPathSegment)
                ),
                "expected InvalidVaultPathSegment for `{raw}`"
            );
        }
    }

    #[test]
    fn vault_path_rejects_whitespace_segments_and_preserves_idempotency() {
        for raw in [
            "/   /",
            "/tmp/parent/   /",
            "/tmp/parent/\u{00A0}/",
            "/tmp/parent/vault /",
            "/tmp/parent/ vault/",
            "/tmp/parent/.. /",
            "/tmp/parent/. /",
            "//server/   /",
            r"\\server\.. \",
            r"\\. \pipe\test",
            r"\\ . \share",
            r"\\bad server\share",
            "C:/   /",
            "C:/vault /",
        ] {
            let parsed = VaultPath::parse(raw);
            assert!(
                matches!(parsed, Err(CoreError::InvalidVaultPathSegment)),
                "expected InvalidVaultPathSegment for `{raw:?}`, got `{parsed:?}`"
            );
        }

        let valid_with_interior_space =
            VaultPath::parse("/home/stefan/My Vault/").expect("interior spaces remain valid");
        assert_eq!(valid_with_interior_space.as_str(), "/home/stefan/My Vault");
        assert_eq!(
            VaultPath::parse(valid_with_interior_space.as_str()).ok(),
            Some(valid_with_interior_space)
        );
    }
}
