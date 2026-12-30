// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Consolidated cross-platform `O_NOFOLLOW`/`O_NONBLOCK`/`O_DIRECTORY` and Windows reparse-point
//! open flags shared across `stratomicon-app` filesystem boundaries.

use std::fs::{Metadata, OpenOptions};
use std::io::Error as IoError;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

/// Linux/Android `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(any(target_os = "linux", target_os = "android"))]
const UNIX_ERRNO_ELOOP: i32 = 40;

/// Apple (`iOS`/`macOS`) `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(target_vendor = "apple")]
const UNIX_ERRNO_ELOOP: i32 = 62;

/// Linux/Android `O_NOFOLLOW | O_DIRECTORY` flags for `arm`/`aarch64`/`powerpc`/`powerpc64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "arm",
        target_arch = "aarch64",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    ),
    any(test, not(target_os = "android"))
))]
const UNIX_OPEN_NOFOLLOW_DIRECTORY: i32 = 0x8000 | 0x4000;

/// Linux/Android `O_NOFOLLOW | O_DIRECTORY` flags for `x86`/`x86_64` and `asm-generic` targets.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "x86",
        target_arch = "x86_64",
        target_arch = "riscv32",
        target_arch = "riscv64",
        target_arch = "s390x",
        target_arch = "loongarch64"
    ),
    any(test, not(target_os = "android"))
))]
const UNIX_OPEN_NOFOLLOW_DIRECTORY: i32 = 0x2_0000 | 0x1_0000;

/// Apple (`iOS`/`macOS`) `O_NOFOLLOW | O_DIRECTORY` flags.
#[cfg(all(target_vendor = "apple", any(test, not(target_os = "android"))))]
const UNIX_OPEN_NOFOLLOW_DIRECTORY: i32 = 0x0100 | 0x0010_0000;

/// Fallback Unix directory open flags when architecture-specific flag values are unknown.
#[cfg(all(
    unix,
    not(target_vendor = "apple"),
    any(test, not(target_os = "android")),
    not(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "riscv32",
            target_arch = "riscv64",
            target_arch = "s390x",
            target_arch = "loongarch64"
        )
    ))
))]
const UNIX_OPEN_NOFOLLOW_DIRECTORY: i32 = 0;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `arm`/`aarch64`/`powerpc`/`powerpc64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "arm",
        target_arch = "aarch64",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    )
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x8000 | 0x800;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `x86`/`x86_64` and `asm-generic` targets.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "x86",
        target_arch = "x86_64",
        target_arch = "riscv32",
        target_arch = "riscv64",
        target_arch = "s390x",
        target_arch = "loongarch64"
    )
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x2_0000 | 0x800;

/// Apple (`iOS`/`macOS`) `O_NOFOLLOW | O_NONBLOCK` flags.
#[cfg(target_vendor = "apple")]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x0100 | 0x0004;

/// Fallback Unix custom open flags when architecture-specific flag values are unknown.
#[cfg(all(
    unix,
    not(target_vendor = "apple"),
    not(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "riscv32",
            target_arch = "riscv64",
            target_arch = "s390x",
            target_arch = "loongarch64"
        )
    ))
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0;

/// Linux `O_PATH | O_NOFOLLOW` flags for `arm`/`aarch64`/`powerpc`/`powerpc64`.
#[cfg(all(
    target_os = "linux",
    any(
        target_arch = "arm",
        target_arch = "aarch64",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    )
))]
const UNIX_OPEN_NOFOLLOW_PATH: i32 = 0x8000 | 0x20_0000;

/// Linux `O_PATH | O_NOFOLLOW` flags for `x86`/`x86_64` and `asm-generic` targets.
#[cfg(all(
    target_os = "linux",
    any(
        target_arch = "x86",
        target_arch = "x86_64",
        target_arch = "riscv32",
        target_arch = "riscv64",
        target_arch = "s390x",
        target_arch = "loongarch64"
    )
))]
const UNIX_OPEN_NOFOLLOW_PATH: i32 = 0x2_0000 | 0x20_0000;

/// Fallback Linux `O_PATH | O_NOFOLLOW` flags when architecture-specific flag values are unknown.
#[cfg(all(
    target_os = "linux",
    not(any(
        target_arch = "arm",
        target_arch = "aarch64",
        target_arch = "powerpc",
        target_arch = "powerpc64",
        target_arch = "x86",
        target_arch = "x86_64",
        target_arch = "riscv32",
        target_arch = "riscv64",
        target_arch = "s390x",
        target_arch = "loongarch64"
    ))
))]
const UNIX_OPEN_NOFOLLOW_PATH: i32 = 0;

/// Linux/Android `O_NONBLOCK` flag preventing `open` from blocking on FIFOs while following symlinks.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "arm",
        target_arch = "aarch64",
        target_arch = "powerpc",
        target_arch = "powerpc64",
        target_arch = "x86",
        target_arch = "x86_64",
        target_arch = "riscv32",
        target_arch = "riscv64",
        target_arch = "s390x",
        target_arch = "loongarch64"
    ),
    any(test, not(target_os = "android"))
))]
const UNIX_OPEN_NONBLOCK: i32 = 0x800;

/// Apple (`iOS`/`macOS`) `O_NONBLOCK` flag.
#[cfg(all(target_vendor = "apple", any(test, not(target_os = "android"))))]
const UNIX_OPEN_NONBLOCK: i32 = 0x0004;

/// Fallback Unix non-blocking open flag when architecture-specific flag values are unknown.
#[cfg(all(
    unix,
    not(target_vendor = "apple"),
    any(test, not(target_os = "android")),
    not(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "riscv32",
            target_arch = "riscv64",
            target_arch = "s390x",
            target_arch = "loongarch64"
        )
    ))
))]
const UNIX_OPEN_NONBLOCK: i32 = 0;

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symbolic links and NTFS junctions.
#[cfg(windows)]
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Windows `FILE_FLAG_BACKUP_SEMANTICS` flag required to open a directory handle.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Applies platform no-follow directory open flags (`O_NOFOLLOW | O_DIRECTORY` on Unix,
/// `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT` on Windows).
#[cfg(any(test, not(target_os = "android")))]
pub(crate) fn apply_nofollow_directory_open_flags(options: &mut OpenOptions) {
    #[cfg(unix)]
    if UNIX_OPEN_NOFOLLOW_DIRECTORY != 0 {
        options.custom_flags(UNIX_OPEN_NOFOLLOW_DIRECTORY);
    }
    #[cfg(windows)]
    options.custom_flags(WINDOWS_FILE_FLAG_BACKUP_SEMANTICS | WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);
    #[cfg(not(any(unix, windows)))]
    let _ = options;
}

/// Applies platform no-follow and non-blocking regular-file open flags (`O_NOFOLLOW | O_NONBLOCK`
/// on Unix, `FILE_FLAG_OPEN_REPARSE_POINT` on Windows).
pub(crate) fn apply_nofollow_nonblock_open_flags(options: &mut OpenOptions) {
    #[cfg(unix)]
    if UNIX_OPEN_NOFOLLOW_NONBLOCK != 0 {
        options.custom_flags(UNIX_OPEN_NOFOLLOW_NONBLOCK);
    }
    #[cfg(windows)]
    options.custom_flags(WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);
    #[cfg(not(any(unix, windows)))]
    let _ = options;
}

/// Applies Linux `O_PATH | O_NOFOLLOW` flags allowing `fstat` and `/proc/self/fd/<fd>`
/// permission recovery on unreadable (`0o000`) entries without following symlinks.
#[cfg(target_os = "linux")]
pub(crate) fn apply_nofollow_path_open_flags(options: &mut OpenOptions) -> bool {
    if UNIX_OPEN_NOFOLLOW_PATH != 0 {
        options.custom_flags(UNIX_OPEN_NOFOLLOW_PATH);
        true
    } else {
        false
    }
}

/// Applies platform non-blocking open flags (`O_NONBLOCK` on Unix) when symlinks are allowed.
#[cfg(any(test, not(target_os = "android")))]
pub(crate) fn apply_nonblock_open_flags(options: &mut OpenOptions) {
    #[cfg(unix)]
    if UNIX_OPEN_NONBLOCK != 0 {
        options.custom_flags(UNIX_OPEN_NONBLOCK);
    }
    #[cfg(not(unix))]
    let _ = options;
}

/// Returns true when `error` indicates `open` rejected a symbolic link via `O_NOFOLLOW` (`ELOOP`).
pub(crate) fn is_symlink_open_error(error: &IoError) -> bool {
    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    {
        error.raw_os_error() == Some(UNIX_ERRNO_ELOOP)
    }
    #[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
    {
        let _ = error;
        false
    }
}

/// Returns true when `metadata` represents a symbolic link or Windows reparse point.
#[must_use]
pub(crate) fn is_symlink_or_reparse_point(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static OPEN_FLAGS_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn nofollow_and_nonblock_flags_are_active_on_supported_unix_targets_and_reject_symlinks() {
        #[cfg(any(
            target_vendor = "apple",
            all(
                any(target_os = "linux", target_os = "android"),
                any(
                    target_arch = "arm",
                    target_arch = "aarch64",
                    target_arch = "powerpc",
                    target_arch = "powerpc64",
                    target_arch = "x86",
                    target_arch = "x86_64",
                    target_arch = "riscv32",
                    target_arch = "riscv64",
                    target_arch = "s390x",
                    target_arch = "loongarch64"
                )
            )
        ))]
        {
            assert_ne!(UNIX_OPEN_NOFOLLOW_NONBLOCK, 0);
            assert_ne!(UNIX_OPEN_NOFOLLOW_DIRECTORY, 0);
            assert_ne!(UNIX_OPEN_NONBLOCK, 0);
        }

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = OPEN_FLAGS_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-open-flags-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        let regular = root.join("regular.txt");
        fs::write(&regular, "ok").expect("write regular");

        let mut regular_opts = OpenOptions::new();
        regular_opts.read(true);
        apply_nofollow_nonblock_open_flags(&mut regular_opts);
        let opened = regular_opts.open(&regular).expect("open regular file");
        let opened_meta = opened.metadata().expect("metadata");
        assert!(!is_symlink_or_reparse_point(&opened_meta));

        #[cfg(unix)]
        {
            let link = root.join("link.txt");
            std::os::unix::fs::symlink(&regular, &link).expect("create symlink");
            let mut link_opts = OpenOptions::new();
            link_opts.read(true);
            apply_nofollow_nonblock_open_flags(&mut link_opts);
            let error = link_opts
                .open(&link)
                .expect_err("O_NOFOLLOW must reject symlink");
            assert!(
                is_symlink_open_error(&error),
                "expected ELOOP symlink open error, got {error:?}"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }
}
