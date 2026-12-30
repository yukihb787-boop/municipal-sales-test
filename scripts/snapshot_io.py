#!/usr/bin/env python3
"""Shared snapshot loading and canonical JSON hashing utilities.

Provides read-only helpers for loading repository data snapshots from a
directory or git ref (supporting both split ``data/bids/*`` and legacy
monolithic ``data/bids.json``, plus per-city ``data/council/<cityId>.json``
detail files), along with deterministic canonical JSON hashing.
"""
import hashlib
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))
from bids_loader import load_bids_from_git, load_bids_merged  # noqa: E402


def canon_hash(obj, length=12):
    """Return a deterministic SHA-256 hex prefix of canonicalized JSON."""
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    return digest[:length] if length is not None else digest


def read_json_if_exists(path):
    """Read and parse a UTF-8 JSON file, returning ``None`` if it does not exist."""
    p = pathlib.Path(path)
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def read_json_from_git(ref, rel_path, repo_root=ROOT):
    """Read and parse a UTF-8 JSON file from ``git show <ref>:<rel_path>``."""
    res = subprocess.run(
        ["git", "show", f"{ref}:{rel_path}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return None
    return json.loads(res.stdout)


def load_snapshot_from_dir(
    root_dir,
    file_map,
    *,
    council_index_key="council_index",
    bids_key="bids",
):
    """Load repository JSON files and per-city council details from ``root_dir``."""
    root = pathlib.Path(root_dir)
    snap = {}
    for key, rel in file_map.items():
        if key == bids_key:
            snap[key] = load_bids_merged(root)
        else:
            snap[key] = read_json_if_exists(root / rel)
    details = {}
    ci = snap.get(council_index_key)
    if isinstance(ci, dict):
        for city in ci.get("cities") or []:
            cid = city.get("cityId") if isinstance(city, dict) else None
            if cid:
                det = read_json_if_exists(root / "data" / "council" / f"{cid}.json")
                if isinstance(det, dict):
                    details[cid] = det
    snap["council_details"] = details
    return snap


def load_snapshot_from_git(
    ref,
    file_map,
    repo_root=ROOT,
    *,
    council_index_key="council_index",
    bids_key="bids",
):
    """Load repository JSON files and per-city council details from git ``ref``."""
    snap = {}
    for key, rel in file_map.items():
        if key == bids_key:
            snap[key] = load_bids_from_git(ref, repo_root)
        else:
            snap[key] = read_json_from_git(ref, rel, repo_root)
    details = {}
    ci = snap.get(council_index_key)
    if isinstance(ci, dict):
        for city in ci.get("cities") or []:
            cid = city.get("cityId") if isinstance(city, dict) else None
            if cid:
                det = read_json_from_git(ref, f"data/council/{cid}.json", repo_root)
                if isinstance(det, dict):
                    details[cid] = det
    snap["council_details"] = details
    return snap
