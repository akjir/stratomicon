#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Safe Cargo target-directory garbage collector for Stratomicon.

Reclaims stale version-bumped `incremental/`, `build/`, and workspace `deps/` artifacts
while preserving active builds (via `.cargo-lock` probing) and third-party dependency caches.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from collections.abc import Iterator
import contextlib
import json
import os
import pathlib
import re
import shutil
import sys
import time

sys.dont_write_bytecode = True

HASH_DIR_RE = re.compile(r"^(.+)-([0-9a-zA-Z]{8,})$")
HEX_HASH_ONLY_RE = re.compile(r"^[0-9a-f]{16}$")
WORKSPACE_CRATE_DIR_PREFIX = "stratomicon-"
WORKSPACE_DEP_FILE_RE = re.compile(
    r"^((?:lib)?stratomicon(?:_[a-z0-9_]+)?|(?:lib)?strat_plugin|cli_integration|integration|scale_benchmarks|lock_contention_benchmarks|build_script_build)"
    r"-([0-9a-f]{16})(\..+)?$"
)
PROFILE_NAMES = frozenset({"debug", "release", "dist"})
CARGO_TARGET_MARKERS = ("CACHEDIR.TAG", ".rustc_info.json")


def configure_utf8_stdio() -> None:
    """Configures UTF-8 stdout/stderr encoding with replacement fallback on Windows/POSIX."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")


def has_cargo_target_marker(target_dir: pathlib.Path) -> bool:
    """Returns True when `target_dir` contains a regular non-symlink Cargo marker file."""
    for marker_name in CARGO_TARGET_MARKERS:
        marker_path = target_dir / marker_name
        if marker_path.is_file() and not marker_path.is_symlink():
            return True
    return False


def _open_lock_handle(lock_path: pathlib.Path, create: bool) -> object | None:
    """Opens a non-symlink `.cargo-lock` handle; returns None if missing and `create` is False."""
    if lock_path.is_symlink():
        raise PermissionError(f"Refusing symlinked lock file: {lock_path}")
    if os.name == "posix":
        flags = os.O_RDWR | (os.O_CREAT if create else 0)
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        flags |= nofollow
        try:
            fd = os.open(str(lock_path), flags, 0o644)
        except FileNotFoundError:
            return None
        return os.fdopen(fd, "rb+")
    try:
        if create and not lock_path.exists():
            return lock_path.open("wb+")
        return lock_path.open("rb+")
    except FileNotFoundError:
        return None


def _try_acquire_handle_lock(handle: object) -> bool:
    """Attempts a non-blocking exclusive lock on an open file handle."""
    if os.name == "posix":
        try:
            import fcntl
        except ImportError:
            return False
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)  # type: ignore[attr-defined]
            return True
        except BlockingIOError:
            return False
        except OSError:
            return False
    if os.name == "nt":
        try:
            import msvcrt
        except ImportError:
            return False
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)  # type: ignore[attr-defined]
            return True
        except OSError:
            return False
    return False


def _release_handle_lock(handle: object) -> None:
    """Releases an exclusive lock and closes the file handle safely."""
    try:
        if os.name == "posix":
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)  # type: ignore[attr-defined]
        elif os.name == "nt":
            import msvcrt

            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)  # type: ignore[attr-defined]
    except OSError:
        pass
    finally:
        try:
            handle.close()  # type: ignore[attr-defined]
        except OSError:
            pass


def _is_lock_file_held(lock_path: pathlib.Path) -> bool:
    """Returns True when a `.cargo-lock` file is held or inaccessible (fail-closed)."""
    if lock_path.is_symlink():
        return True
    try:
        handle = _open_lock_handle(lock_path, create=False)
    except OSError:
        return True
    if handle is None:
        return False
    try:
        if not _try_acquire_handle_lock(handle):
            try:
                handle.close()  # type: ignore[attr-defined]
            except OSError:
                pass
            return True
        _release_handle_lock(handle)
        return False
    except OSError:
        try:
            handle.close()  # type: ignore[attr-defined]
        except OSError:
            pass
        return True


@contextlib.contextmanager
def hold_cargo_target_locks(
    target_dir: pathlib.Path,
    profile_dirs: list[pathlib.Path],
    dry_run: bool = False,
) -> Iterator[bool]:
    """Holds non-blocking exclusive locks across root and profile `.cargo-lock` files during GC."""
    root_lock = target_dir / ".cargo-lock"
    lock_candidates: list[tuple[pathlib.Path, bool]] = [(root_lock, not dry_run)]
    for profile_dir in profile_dirs:
        lock_candidates.append((profile_dir / ".cargo-lock", False))

    acquired: list[object] = []
    try:
        for lock_path, allow_create in lock_candidates:
            if lock_path.is_symlink():
                yield False
                return
            try:
                handle = _open_lock_handle(lock_path, create=allow_create)
            except OSError:
                yield False
                return
            if handle is None:
                continue
            if not _try_acquire_handle_lock(handle):
                try:
                    handle.close()  # type: ignore[attr-defined]
                except OSError:
                    pass
                yield False
                return
            acquired.append(handle)
        yield True
    finally:
        for handle in reversed(acquired):
            _release_handle_lock(handle)


def is_cargo_target_locked(
    target_dir: pathlib.Path,
    profile_dirs: list[pathlib.Path] | None = None,
) -> bool:
    """Returns True when any root or per-profile `.cargo-lock` inside `target_dir` is held."""
    candidates = [target_dir / ".cargo-lock"]
    for profile_dir in profile_dirs or ():
        candidates.append(profile_dir / ".cargo-lock")
    return any(_is_lock_file_held(candidate) for candidate in candidates)


def compute_entry_mtime_fast(path: pathlib.Path) -> float:
    """Computes entry recency via shallow lstat (entry + direct children) without full tree walks."""
    try:
        st = path.lstat()
    except OSError:
        return 0.0
    newest_mtime = st.st_mtime
    if not path.is_dir() or path.is_symlink():
        return newest_mtime
    try:
        with os.scandir(path) as entries:
            for entry in entries:
                try:
                    entry_stat = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if entry_stat.st_mtime > newest_mtime:
                    newest_mtime = entry_stat.st_mtime
    except OSError:
        pass
    return newest_mtime


def compute_entry_bytes(path: pathlib.Path) -> int:
    """Returns exact total byte size for a file or directory without following symlinks."""
    try:
        st = path.lstat()
    except OSError:
        return 0
    if not path.is_dir() or path.is_symlink():
        return st.st_size

    total_bytes = 0
    stack = [path]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        entry_stat = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(pathlib.Path(entry.path))
                    else:
                        total_bytes += entry_stat.st_size
        except OSError:
            continue
    return total_bytes


def discover_profile_dirs(target_dir: pathlib.Path) -> list[pathlib.Path]:
    """Finds Cargo profile directories (`debug`, `release`, `dist`, and `<triple>/<profile>`)."""
    found: list[pathlib.Path] = []
    if not target_dir.is_dir() or target_dir.is_symlink():
        return found
    try:
        children = sorted(target_dir.iterdir())
    except OSError:
        return found

    for child in children:
        if child.is_symlink() or not child.is_dir():
            continue
        if child.name in PROFILE_NAMES:
            found.append(child)
            continue
        # Cross-compilation target triple or nested rust-analyzer target dir.
        if "-" in child.name:
            for profile in sorted(PROFILE_NAMES):
                nested = child / profile
                if nested.is_dir() and not nested.is_symlink():
                    found.append(nested)
            if child.name == "rust-analyzer":
                for nested_child in sorted(child.iterdir()):
                    if nested_child.is_symlink() or not nested_child.is_dir():
                        continue
                    if nested_child.name in PROFILE_NAMES:
                        continue
                    if "-" in nested_child.name:
                        for profile in sorted(PROFILE_NAMES):
                            deep = nested_child / profile
                            if deep.is_dir() and not deep.is_symlink():
                                found.append(deep)
    return found


def select_stale_entries_from_groups(
    groups: dict[str, list[tuple[float, pathlib.Path]]],
    keep_newest: int,
    cutoff_timestamp: float,
) -> list[tuple[pathlib.Path, int]]:
    """Selects entries ranked past `keep_newest` older than `cutoff_timestamp`, sizing only stale hits."""
    stale: list[tuple[pathlib.Path, int]] = []
    for entries in groups.values():
        entries.sort(key=lambda item: item[0], reverse=True)
        for mtime, entry_path in entries[keep_newest:]:
            if mtime <= cutoff_timestamp:
                stale.append((entry_path, compute_entry_bytes(entry_path)))
    return stale


def collect_profile_stale_entries(
    profile_dir: pathlib.Path,
    keep_incremental: int,
    keep_build: int,
    keep_deps: int,
    cutoff_timestamp: float,
) -> list[tuple[pathlib.Path, int]]:
    """Collects stale hashed workspace artifacts inside one Cargo profile directory."""
    stale: list[tuple[pathlib.Path, int]] = []

    inc_dir = profile_dir / "incremental"
    if inc_dir.is_dir() and not inc_dir.is_symlink():
        inc_groups: dict[str, list[tuple[float, pathlib.Path]]] = defaultdict(list)
        for child in inc_dir.iterdir():
            if child.is_symlink() or not child.is_dir():
                continue
            match = HASH_DIR_RE.match(child.name)
            if match is None:
                continue
            inc_groups[match.group(1)].append((compute_entry_mtime_fast(child), child))
        stale.extend(select_stale_entries_from_groups(inc_groups, keep_incremental, cutoff_timestamp))

    build_dir = profile_dir / "build"
    if build_dir.is_dir() and not build_dir.is_symlink():
        build_groups: dict[str, list[tuple[float, pathlib.Path]]] = defaultdict(list)
        nested_workspace_groups: dict[str, list[tuple[float, pathlib.Path]]] = defaultdict(list)
        for child in build_dir.iterdir():
            if child.is_symlink() or not child.is_dir():
                continue
            # Cargo 1.101+ nested build layout: build/<crate-name>/<16-hex-hash>/{fingerprint,out}
            if child.name.startswith(WORKSPACE_CRATE_DIR_PREFIX):
                nested_hashes = [
                    sub
                    for sub in child.iterdir()
                    if not sub.is_symlink()
                    and sub.is_dir()
                    and HEX_HASH_ONLY_RE.match(sub.name) is not None
                ]
                if nested_hashes:
                    for sub in nested_hashes:
                        nested_workspace_groups[child.name].append((compute_entry_mtime_fast(sub), sub))
                    continue
            # Classic Cargo flat layout: build/<crate>-<hash>/
            match = HASH_DIR_RE.match(child.name)
            if match is None:
                continue
            has_out = (child / "out").is_dir()
            group_key = f"{match.group(1)}::{'out' if has_out else 'bin'}"
            build_groups[group_key].append((compute_entry_mtime_fast(child), child))
        stale.extend(select_stale_entries_from_groups(build_groups, keep_build, cutoff_timestamp))
        stale.extend(
            select_stale_entries_from_groups(
                nested_workspace_groups,
                max(4, keep_build * 2),
                cutoff_timestamp,
            )
        )

    deps_dir = profile_dir / "deps"
    if deps_dir.is_dir() and not deps_dir.is_symlink():
        dep_groups: dict[str, list[tuple[float, pathlib.Path]]] = defaultdict(list)
        for child in deps_dir.iterdir():
            if child.is_symlink() or child.is_dir():
                continue
            match = WORKSPACE_DEP_FILE_RE.match(child.name)
            if match is None:
                continue
            stem = match.group(1)
            suffix = match.group(3) or ""
            dep_groups[f"{stem}::{suffix}"].append((compute_entry_mtime_fast(child), child))
        stale.extend(select_stale_entries_from_groups(dep_groups, keep_deps, cutoff_timestamp))

    return stale


def remove_entry_safely(path: pathlib.Path) -> bool:
    """Removes a single file or directory safely, returning True on success."""
    try:
        if path.is_symlink() or not path.exists():
            return False
        if path.is_dir():
            shutil.rmtree(path)
        else:
            path.unlink()
        return True
    except OSError:
        return False


def format_bytes(byte_count: int) -> str:
    """Formats a byte count into a concise human-readable unit string."""
    gib = 1024 ** 3
    mib = 1024 ** 2
    kib = 1024
    if byte_count >= gib:
        return f"{byte_count / gib:.2f} GiB"
    if byte_count >= mib:
        return f"{byte_count / mib:.1f} MiB"
    if byte_count >= kib:
        return f"{byte_count / kib:.1f} KiB"
    return f"{byte_count} B"


def run_gc(
    target_dirs: list[pathlib.Path],
    min_age_hours: float,
    keep_incremental: int,
    keep_build: int,
    keep_deps: int,
    dry_run: bool,
) -> dict[str, object]:
    """Executes garbage collection across `target_dirs` and returns structured metrics."""
    cutoff_timestamp = time.time() - (max(0.0, min_age_hours) * 3600.0)
    reclaimed_bytes = 0
    removed_entries = 0
    skipped_locked: list[str] = []
    skipped_unmarked: list[str] = []
    scanned_dirs: list[str] = []

    for raw_dir in target_dirs:
        if raw_dir.is_symlink():
            skipped_unmarked.append(str(raw_dir))
            continue
        if not raw_dir.is_dir():
            continue
        target_dir = raw_dir.resolve()
        if not has_cargo_target_marker(target_dir):
            skipped_unmarked.append(str(target_dir))
            continue
        profile_dirs = discover_profile_dirs(target_dir)
        with hold_cargo_target_locks(target_dir, profile_dirs, dry_run=dry_run) as lock_acquired:
            if not lock_acquired:
                skipped_locked.append(str(target_dir))
                continue

            scanned_dirs.append(str(target_dir))
            for profile_dir in profile_dirs:
                stale_entries = collect_profile_stale_entries(
                    profile_dir=profile_dir,
                    keep_incremental=keep_incremental,
                    keep_build=keep_build,
                    keep_deps=keep_deps,
                    cutoff_timestamp=cutoff_timestamp,
                )
                for entry_path, byte_size in stale_entries:
                    if dry_run:
                        reclaimed_bytes += byte_size
                        removed_entries += 1
                    elif remove_entry_safely(entry_path):
                        reclaimed_bytes += byte_size
                        removed_entries += 1

    return {
        "dry_run": dry_run,
        "reclaimed_bytes": reclaimed_bytes,
        "reclaimed_human": format_bytes(reclaimed_bytes),
        "removed_entries": removed_entries,
        "scanned_dirs": scanned_dirs,
        "skipped_locked": skipped_locked,
        "skipped_unmarked": skipped_unmarked,
    }


def build_arg_parser() -> argparse.ArgumentParser:
    """Builds CLI argument parser for scripts/cargo-gc.py."""
    parser = argparse.ArgumentParser(
        description="Safely prune stale hashed Cargo workspace artifacts while preserving third-party caches."
    )
    parser.add_argument(
        "--target-dir",
        action="append",
        default=[],
        help="Cargo target directory containing CACHEDIR.TAG (repeatable).",
    )
    parser.add_argument(
        "--min-age-hours",
        type=float,
        default=1.0,
        help="Minimum age in hours before stale duplicate entries are pruned (default: 1.0).",
    )
    parser.add_argument(
        "--keep",
        type=int,
        default=1,
        help="Newest incremental hash directory count to keep per crate (default: 1).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Report reclaimable disk space without deleting files.",
    )
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="Suppress output when zero entries are pruned.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit JSON metrics instead of human-readable summary.",
    )
    return parser


def default_target_dirs(repo_root: pathlib.Path) -> list[pathlib.Path]:
    """Discovers default Cargo and worktree target caches including `-wasm` sibling dirs."""
    candidates: list[pathlib.Path] = [
        repo_root / "build" / "cargo",
        repo_root / "build" / "wasm",
    ]
    wt_bases: list[pathlib.Path] = [repo_root.parent / f"{repo_root.name}-wt"]
    if repo_root.parent.name.endswith("-wt"):
        wt_bases.append(repo_root.parent)

    seen: set[pathlib.Path] = set(candidates)
    for wt_base in wt_bases:
        for fixed in (wt_base / ".target", wt_base / ".target-wasm"):
            if fixed not in seen:
                seen.add(fixed)
                candidates.append(fixed)
        if wt_base.is_dir() and not wt_base.is_symlink():
            try:
                children = sorted(wt_base.iterdir())
            except OSError:
                children = []
            for child in children:
                if (
                    child.name.endswith("-wasm")
                    and child.is_dir()
                    and not child.is_symlink()
                    and child not in seen
                ):
                    seen.add(child)
                    candidates.append(child)
    return candidates


def main(argv: list[str] | None = None) -> int:
    """Entry point for scripts/cargo-gc.py."""
    configure_utf8_stdio()
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    if args.keep < 1:
        print("Error: --keep must be >= 1.", file=sys.stderr)
        return 2

    target_dirs = [pathlib.Path(item) for item in args.target_dir if item.strip()]
    if not target_dirs:
        repo_root = pathlib.Path(__file__).resolve().parents[1]
        target_dirs = default_target_dirs(repo_root)

    keep_inc = args.keep
    keep_build = max(2, args.keep)
    keep_deps = max(2, args.keep)
    result = run_gc(
        target_dirs=target_dirs,
        min_age_hours=args.min_age_hours,
        keep_incremental=keep_inc,
        keep_build=keep_build,
        keep_deps=keep_deps,
        dry_run=args.dry_run,
    )

    if args.json:
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0

    removed = int(result["removed_entries"])  # type: ignore[arg-type]
    if args.quiet and removed == 0:
        return 0
    verb = "Would reclaim" if args.dry_run else "Reclaimed"
    print(
        f"Cargo GC: {verb} {result['reclaimed_human']} across {removed} stale workspace artifact(s)."
    )
    if result["skipped_locked"]:
        print(
            f"Cargo GC: skipped active locked target dir(s): {', '.join(result['skipped_locked'])}"  # type: ignore[arg-type]
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
