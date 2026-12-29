#!/usr/bin/env python3
"""Generate assets/app-meta.js deterministically from config/app-meta.json.

Usage:
    python3 scripts/build_app_meta.py [--root <repo>] [--check]
"""
import argparse
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from atomic_io import atomic_write_text  # noqa: E402

SRC_REL = pathlib.Path("config") / "app-meta.json"
OUT_REL = pathlib.Path("assets") / "app-meta.js"


def render_app_meta_js(meta):
    payload = json.dumps(meta, ensure_ascii=False, separators=(",", ":"))
    return (
        "/* Auto-generated from config/app-meta.json by scripts/build_app_meta.py. Do not edit directly. */\n"
        "(function (global) {\n"
        '  "use strict";\n'
        f"  global.APP_META = {payload};\n"
        '})(typeof window !== "undefined" ? window : globalThis);\n'
    )


def build_app_meta(root=ROOT, check_only=False):
    root = pathlib.Path(root)
    src_path = root / SRC_REL
    out_path = root / OUT_REL
    meta = json.loads(src_path.read_text(encoding="utf-8"))
    rendered = render_app_meta_js(meta)
    current = out_path.read_text(encoding="utf-8") if out_path.exists() else None
    changed = current != rendered
    if changed and not check_only:
        atomic_write_text(out_path, rendered)
    return {
        "changed": changed,
        "written": bool(changed and not check_only),
        "outPath": str(out_path),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="Build assets/app-meta.js from config/app-meta.json.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--check", action="store_true", help="Exit 1 if assets/app-meta.js is missing or out of sync")
    args = parser.parse_args(argv)
    try:
        res = build_app_meta(root=args.root, check_only=args.check)
    except (FileNotFoundError, json.JSONDecodeError, OSError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    if args.check:
        if res["changed"]:
            print("FAIL assets/app-meta.js is out of sync with config/app-meta.json", file=sys.stderr)
            return 1
        print("OK assets/app-meta.js is in sync")
        return 0
    print("UPDATED assets/app-meta.js" if res["written"] else "OK (unchanged) assets/app-meta.js")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
