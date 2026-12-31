#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

# Builds a deterministic, versioned Stratomicon Plugin Dev SDK release bundle:
#   <out-dir>/stratomicon-plugin-sdk-<version>.tar.gz
#   <out-dir>/stratomicon-plugin-sdk-<version>.tar.gz.sha256

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPOSITORY_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=scripts/_shell_common.sh
source "${SCRIPT_DIR}/_shell_common.sh"
OUT_DIR="${REPOSITORY_ROOT}/dist/sdk"
VERSION_OVERRIDE=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --out-dir)
            if [[ $# -lt 2 ]]; then
                echo "Missing value for --out-dir" >&2
                exit 1
            fi
            OUT_DIR="$2"
            shift 2
            ;;
        --version)
            if [[ $# -lt 2 ]]; then
                echo "Missing value for --version" >&2
                exit 1
            fi
            VERSION_OVERRIDE="$2"
            shift 2
            ;;
        -h|--help)
            echo "Usage: $0 [--version <X.Y.Z>] [--out-dir <dir>]"
            exit 0
            ;;
        *)
            echo "Unknown argument: $1" >&2
            exit 1
            ;;
    esac
done

resolve_python_cmd || exit 1

NATIVE_SYNC_SCRIPT="$(to_native_path "${REPOSITORY_ROOT}/scripts/sync-plugin-api.py")"
NATIVE_REPO_ROOT="$(to_native_path "${REPOSITORY_ROOT}")"
NATIVE_OUT_DIR="$(to_native_path "${OUT_DIR}")"

"${PYTHON_CMD[@]}" "${NATIVE_SYNC_SCRIPT}" --check

"${PYTHON_CMD[@]}" - "${NATIVE_REPO_ROOT}" "${NATIVE_OUT_DIR}" "${VERSION_OVERRIDE}" <<'PY'
import gzip
import hashlib
import io
import json
import os
import pathlib
import re
import sys
import tarfile
import tempfile

repo_root = pathlib.Path(sys.argv[1]).resolve()
out_dir = pathlib.Path(sys.argv[2]).resolve()
version_override = sys.argv[3].strip()

if version_override:
    version = version_override.lstrip("v")
else:
    tauri_conf = json.loads(
        (repo_root / "crates" / "stratomicon-app" / "tauri.conf.json").read_text(encoding="utf-8")
    )
    version = str(tauri_conf["version"]).strip()

if not re.match(r"^\d+\.\d+\.\d+$", version):
    raise SystemExit(f"Invalid SDK SemVer version: {version!r}")

contract = json.loads(
    (repo_root / "docs" / "contracts" / "plugin-api-contract.json").read_text(encoding="utf-8")
)

root_prefix = f"stratomicon-plugin-sdk-{version}"
bundle_files: dict[str, tuple[bytes, int]] = {}


def add_file(rel_dst: str, src_path: pathlib.Path, mode: int = 0o644) -> None:
    if src_path.is_symlink() or not src_path.is_file():
        raise SystemExit(f"Missing or symlinked SDK input file: {src_path}")
    bundle_files[f"{root_prefix}/{rel_dst}"] = (src_path.read_bytes(), mode)


def add_text(rel_dst: str, content: str, mode: int = 0o644) -> None:
    bundle_files[f"{root_prefix}/{rel_dst}"] = (content.encode("utf-8"), mode)


def add_tree(dst_prefix: str, src_dir: pathlib.Path, suffixes: tuple[str, ...]) -> None:
    for path in sorted(src_dir.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        if path.suffix not in suffixes:
            continue
        rel = path.relative_to(src_dir).as_posix()
        add_file(f"{dst_prefix}/{rel}", path, 0o644)


# 1. Machine-readable contract, generated overview, and consolidated ambient .d.ts
add_file("plugin-api-contract.json", repo_root / "docs" / "contracts" / "plugin-api-contract.json")
add_file("plugin-api-overview.md", repo_root / "docs" / "contracts" / "plugin-api-overview.md")
add_file("types/stratomicon-plugin-sdk.d.ts", repo_root / "sdk" / "types" / "stratomicon-plugin-sdk.d.ts")

# 2. Convenience copy of stratomicon-ui for standalone UI unit tests and CSS token preview
add_tree("stratomicon-ui", repo_root / "frontend" / "stratomicon-ui", (".js", ".css"))

# 3. Runtime ES modules backing createPluginTestHost (preserving exact relative import layout)
add_tree("runtime/frontend", repo_root / "frontend", (".js", ".css", ".html"))
add_tree("runtime/tests/frontend/helpers", repo_root / "tests" / "frontend" / "helpers", (".mjs", ".js"))
add_tree("runtime/sdk/plugin-test-host", repo_root / "sdk" / "plugin-test-host", (".mjs", ".js"))

# 4. Clean top-level test-host entry point and portable hygiene tool
add_text(
    "test-host/index.mjs",
    "\n".join(
        [
            "// SPDX-License-Identifier: GPL-3.0-or-later",
            "// Copyright (C) 2026 Stefan Stark",
            "",
            "export {",
            "    MockElement,",
            "    STRATOMICON_UI,",
            "    STRATOMICON_UI_VERSION,",
            "    createEmptyVaultStats,",
            "    createMockDocument,",
            "    createMockDocumentFromIndexHtml,",
            "    createPluginTestHost,",
            "    createSafeTestTimers,",
            "    createSandboxTestHarness,",
            "    createSkeletonTransport,",
            "    loadPluginDescriptorFromDir,",
            "    settleSandboxMessages,",
            "    waitForCondition,",
            "    waitForSandboxCondition,",
            '} from "../runtime/sdk/plugin-test-host/index.mjs";',
            "",
        ]
    ),
)
add_file("tools/check-plugin-hygiene.py", repo_root / "sdk" / "tools" / "check-plugin-hygiene.py", 0o755)

# 5. Deterministic sdk-manifest.json indexing all packaged files and SHA-256 digests
manifest_entries = []
for archive_path in sorted(bundle_files.keys()):
    data, _mode = bundle_files[archive_path]
    rel_inside = archive_path[len(root_prefix) + 1 :]
    manifest_entries.append(
        {
            "bytes": len(data),
            "path": rel_inside,
            "sha256": hashlib.sha256(data).hexdigest(),
        }
    )

sdk_manifest = {
    "bridgeProtocolVersion": contract["bridgeProtocolVersion"],
    "contractVersion": contract["contractVersion"],
    "files": manifest_entries,
    "pluginSpecVersion": contract["pluginSpecVersion"],
    "rulesetSpecVersion": contract["rulesetSpecVersion"],
    "schemaVersion": 1,
    "sdkVersion": version,
    "uiKitVersion": contract["uiKitVersion"],
}
add_text("sdk-manifest.json", json.dumps(sdk_manifest, indent=2, sort_keys=True) + "\n")

out_dir.mkdir(parents=True, exist_ok=True)
tarball_name = f"stratomicon-plugin-sdk-{version}.tar.gz"
tarball_path = out_dir / tarball_name
sha_path = out_dir / f"{tarball_name}.sha256"

# Write byte-deterministic gzip + tar archive (mtime=0, sorted entries, zero uid/gid/name metadata).
raw_tar = io.BytesIO()
with tarfile.open(fileobj=raw_tar, mode="w", format=tarfile.USTAR_FORMAT) as archive:
    for archive_path in sorted(bundle_files.keys()):
        data, mode = bundle_files[archive_path]
        info = tarfile.TarInfo(name=archive_path)
        info.size = len(data)
        info.mode = mode
        info.mtime = 0
        info.uid = 0
        info.gid = 0
        info.uname = ""
        info.gname = ""
        archive.addfile(info, io.BytesIO(data))

gz_buf = io.BytesIO()
with gzip.GzipFile(filename="", mode="wb", fileobj=gz_buf, compresslevel=9, mtime=0) as gz:
    gz.write(raw_tar.getvalue())

tarball_bytes = gz_buf.getvalue()
digest = hashlib.sha256(tarball_bytes).hexdigest()


def write_bytes_atomically(dest_path: pathlib.Path, data: bytes) -> None:
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{dest_path.name}.",
        suffix=".tmp",
        dir=str(dest_path.parent),
    )
    tmp_path = pathlib.Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp_path, dest_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


write_bytes_atomically(tarball_path, tarball_bytes)
write_bytes_atomically(sha_path, f"{digest}  {tarball_name}\n".encode("utf-8"))

print(f"Built {tarball_path} ({len(tarball_bytes)} bytes, sha256={digest})")
PY
