# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Modular Stratomicon rule-checking package loaded lazily by scripts/check-rules.py."""

from __future__ import annotations

import pathlib
import sys

sys.dont_write_bytecode = True

_SCRIPTS_DIR = str(pathlib.Path(__file__).resolve().parent.parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)
