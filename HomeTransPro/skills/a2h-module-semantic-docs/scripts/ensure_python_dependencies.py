#!/usr/bin/env python3
"""Ensure Python dependencies required by the module semantic scanner."""

from __future__ import annotations

import importlib
import json
import subprocess
import sys
from typing import Dict


REQUIRED_PACKAGES: Dict[str, str] = {
    "json5": "json5",
}


def ensure_package(import_name: str, package_name: str) -> None:
    try:
        importlib.import_module(import_name)
        return
    except ImportError:
        pass

    command = [
        sys.executable,
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
    ]

    in_virtual_environment = sys.prefix != getattr(sys, "base_prefix", sys.prefix)
    if not in_virtual_environment:
        command.append("--user")

    command.append(package_name)
    subprocess.run(command, check=True)
    importlib.import_module(import_name)


def main() -> int:
    try:
        for import_name, package_name in REQUIRED_PACKAGES.items():
            ensure_package(import_name, package_name)
    except (ImportError, subprocess.CalledProcessError) as exc:
        print(json.dumps({
            "error": "python_dependency_initialization_failed",
            "message": "Failed to install or import a required scanner dependency.",
            "details": str(exc),
        }, ensure_ascii=False, indent=2))
        return 2

    print(json.dumps({
        "status": "ok",
        "dependencies": sorted(REQUIRED_PACKAGES.keys()),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
