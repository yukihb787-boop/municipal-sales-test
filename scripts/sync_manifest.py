#!/usr/bin/env python3
"""Deterministically rebuild and synchronize data/manifest.json from all layers.

Reads data/plans.json, data/budgets.json, data/bids.json, data/proposals.json,
and data/council/index.json, recomputes counts/updatedAt/generatedAt (max of
all layer updatedAt values), and writes data/manifest.json atomically via a
staging batch.

Usage:
    python3 scripts/sync_manifest.py [--root <repo>] [--check] [--format text|json]
"""
import argparse
import collections
import datetime
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from atomic_io import StagingBatch  # noqa: E402
from bids_loader import load_bids_index_only  # noqa: E402

ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DEFAULT_VERSION = "3.0.0"
DEFAULT_FREQUENCIES = {
    "plans": "年1回〜数年",
    "budgets": "年4回",
    "bids": "月2回",
    "proposals": "月1回・随時",
    "council": "定例会ごと",
}
SIMPLE_LAYERS = ("plans", "budgets", "bids", "proposals")


def _require_iso_date(value, label):
    if not isinstance(value, str) or not ISO_DATE_RE.match(value):
        raise ValueError(f"invalid or missing ISO date for {label}: {value!r}")
    try:
        datetime.date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"invalid ISO date for {label}: {value!r}") from exc
    return value


def _load_json(path):
    return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))


def _compute_council_counts(index_data):
    items = index_data.get("items")
    if not isinstance(items, list):
        raise ValueError("data/council/index.json: items must be a list")
    cities = index_data.get("cities")
    if not isinstance(cities, list) or not cities:
        raise ValueError("data/council/index.json: cities must be a non-empty list")
    city_ids = [c["cityId"] for c in cities if isinstance(c, dict) and c.get("cityId")]
    by_status = dict(collections.Counter(i.get("status") for i in items))
    by_city = {cid: sum(1 for i in items if i.get("cityId") == cid) for cid in city_ids}
    by_session = dict(sorted(collections.Counter(i.get("sessionKey") for i in items).items()))
    return {
        "total": len(items),
        "byStatus": by_status,
        "byCity": by_city,
        "bySessionKey": by_session,
    }


def _compute_offline_cache_sizes(root, file_size_overrides=None):
    """Compute deterministic byte sizes for initial data and offline-save payloads."""
    root = pathlib.Path(root)
    overrides = file_size_overrides or {}

    def _size_of(rel_posix):
        if rel_posix in overrides:
            return int(overrides[rel_posix])
        p = root / rel_posix
        return p.stat().st_size if p.exists() else 0

    split_bids = (root / "data" / "bids" / "index.json").exists()
    bids_idx_rel = "data/bids/index.json" if split_bids else "data/bids.json"
    initial_rels = [
        "data/plans.json",
        "data/budgets.json",
        bids_idx_rel,
        "data/proposals.json",
        "data/council/index.json",
    ]
    initial_bytes = sum(_size_of(r) for r in initial_rels)

    city_ids = []
    ci_path = root / "data" / "council" / "index.json"
    if ci_path.exists():
        try:
            ci_data = _load_json(ci_path)
            city_ids = [
                c["cityId"]
                for c in (ci_data.get("cities") or [])
                if isinstance(c, dict) and c.get("cityId")
            ]
        except (ValueError, OSError):
            city_ids = []
    offline_rels = [f"data/council/{cid}.json" for cid in city_ids]
    if split_bids:
        offline_rels.extend(f"data/bids/{cid}.json" for cid in city_ids)
    offline_rels.append("config/product-keywords.json")
    offline_save_bytes = sum(_size_of(r) for r in offline_rels)

    return {
        "initialDataBytes": initial_bytes,
        "offlineSaveBytes": offline_save_bytes,
        "totalDataBytes": initial_bytes + offline_save_bytes,
    }


def build_manifest(root=ROOT, council_index=None, bids_index=None, file_size_overrides=None):
    """Build deterministic manifest payload from layer JSON files under ``root``.

    ``council_index`` / ``bids_index`` may be passed directly when
    validating/staging an updated index before committing it to disk.
    ``file_size_overrides`` maps POSIX relative paths to staged byte sizes.
    """
    root = pathlib.Path(root)
    manifest_path = root / "data" / "manifest.json"
    existing = _load_json(manifest_path) if manifest_path.exists() else {}
    existing_layers = existing.get("layers") if isinstance(existing.get("layers"), dict) else {}

    version = existing.get("version") or DEFAULT_VERSION
    layers = {}
    dates = []

    for name in SIMPLE_LAYERS:
        if name == "bids":
            data = bids_index if bids_index is not None else load_bids_index_only(root)
            if not isinstance(data, dict):
                raise FileNotFoundError(f"bids data missing under {root}")
            label_path = "data/bids/index.json" if (root / "data" / "bids" / "index.json").exists() or bids_index is not None else "data/bids.json"
        else:
            layer_path = root / "data" / f"{name}.json"
            data = _load_json(layer_path)
            label_path = f"data/{name}.json"
        items = data.get("items")
        if not isinstance(items, list):
            raise ValueError(f"{label_path}: items must be a list")
        updated_at = _require_iso_date(data.get("updatedAt"), f"{label_path} updatedAt")
        freq = (existing_layers.get(name) or {}).get("frequency") or DEFAULT_FREQUENCIES[name]
        layers[name] = {
            "updatedAt": updated_at,
            "frequency": freq,
            "count": len(items),
        }
        dates.append(updated_at)

    idx_data = council_index if council_index is not None else _load_json(root / "data" / "council" / "index.json")
    council_updated = _require_iso_date(idx_data.get("updatedAt"), "data/council/index.json updatedAt")
    council_counts = _compute_council_counts(idx_data)
    council_freq = (existing_layers.get("council") or {}).get("frequency") or DEFAULT_FREQUENCIES["council"]
    layers["council"] = {
        "updatedAt": council_updated,
        "frequency": council_freq,
        "count": council_counts["total"],
        "byStatus": council_counts["byStatus"],
        "byCity": council_counts["byCity"],
        "bySessionKey": council_counts["bySessionKey"],
    }
    dates.append(council_updated)

    return {
        "version": version,
        "generatedAt": max(dates),
        "offlineCache": _compute_offline_cache_sizes(root, file_size_overrides=file_size_overrides),
        "layers": layers,
    }


def _describe_manifest_diff(old_manifest, new_manifest):
    diffs = []
    if not isinstance(old_manifest, dict):
        return ["manifest.json missing or invalid"]
    if old_manifest.get("version") != new_manifest.get("version"):
        diffs.append(f"version: {old_manifest.get('version')!r} -> {new_manifest.get('version')!r}")
    if old_manifest.get("generatedAt") != new_manifest.get("generatedAt"):
        diffs.append(f"generatedAt: {old_manifest.get('generatedAt')!r} -> {new_manifest.get('generatedAt')!r}")
    old_oc = old_manifest.get("offlineCache") if isinstance(old_manifest.get("offlineCache"), dict) else {}
    new_oc = new_manifest.get("offlineCache") if isinstance(new_manifest.get("offlineCache"), dict) else {}
    for key in ("initialDataBytes", "offlineSaveBytes", "totalDataBytes"):
        if old_oc.get(key) != new_oc.get(key):
            diffs.append(f"offlineCache.{key}: {old_oc.get(key)!r} -> {new_oc.get(key)!r}")
    old_layers = old_manifest.get("layers") if isinstance(old_manifest.get("layers"), dict) else {}
    for name, new_layer in new_manifest["layers"].items():
        old_layer = old_layers.get(name) if isinstance(old_layers.get(name), dict) else {}
        for key in new_layer:
            if old_layer.get(key) != new_layer.get(key):
                diffs.append(f"layers.{name}.{key}: {old_layer.get(key)!r} -> {new_layer.get(key)!r}")
    extra_layers = sorted(set(old_layers) - set(new_manifest["layers"]))
    if extra_layers:
        diffs.append(f"layers removed: {extra_layers!r}")
    return diffs


def sync_manifest(root=ROOT, check_only=False):
    """Synchronize (or check) data/manifest.json. Returns a structured result dict."""
    root = pathlib.Path(root)
    manifest_path = root / "data" / "manifest.json"
    new_manifest = build_manifest(root)
    new_text = json.dumps(new_manifest, ensure_ascii=False, indent=1) + "\n"

    old_text = manifest_path.read_text(encoding="utf-8") if manifest_path.exists() else None
    old_manifest = json.loads(old_text) if old_text is not None else None
    changed = old_text != new_text
    diffs = _describe_manifest_diff(old_manifest, new_manifest) if changed else []

    if changed and not check_only:
        with StagingBatch(root) as batch:
            batch.stage_text("data/manifest.json", new_text)
            batch.commit()

    return {
        "changed": changed,
        "written": bool(changed and not check_only),
        "generatedAt": new_manifest["generatedAt"],
        "version": new_manifest["version"],
        "diffs": diffs,
        "manifest": new_manifest,
    }


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Synchronize data/manifest.json deterministically.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--check", action="store_true", help="Check only; exit 1 if out of sync")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        res = sync_manifest(root=pathlib.Path(args.root), check_only=args.check)
    except (ValueError, json.JSONDecodeError, FileNotFoundError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.format == "json":
        out = {
            "changed": res["changed"],
            "written": res["written"],
            "generatedAt": res["generatedAt"],
            "version": res["version"],
            "diffs": res["diffs"],
        }
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        if args.check:
            if res["changed"]:
                print("FAIL manifest out of sync")
                for d in res["diffs"]:
                    print("-", d)
            else:
                print(f"OK manifest generatedAt={res['generatedAt']} version={res['version']}")
        else:
            state = "UPDATED" if res["written"] else "OK (unchanged)"
            print(f"{state} manifest generatedAt={res['generatedAt']} version={res['version']}")

    return 1 if (args.check and res["changed"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
