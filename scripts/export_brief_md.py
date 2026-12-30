#!/usr/bin/env python3
"""Deprecated compatibility shim.

MD generation is single-sourced in assets/app-export.js and run via
scripts/export_brief_md.mjs (Node). This shim only forwards arguments so
that CI (.github/workflows/validate.yml) keeps working until it is updated
to call Node directly; delete this file once that update lands.
"""
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

if __name__ == "__main__":
    result = subprocess.run(
        ["node", str(ROOT / "scripts" / "export_brief_md.mjs"), *sys.argv[1:]],
        cwd=ROOT,
    )
    sys.exit(result.returncode)
