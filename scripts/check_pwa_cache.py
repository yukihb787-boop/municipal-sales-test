#!/usr/bin/env python3
"""Check PWA Service Worker cache version and data-generation consistency.

Static checks (always run against ``--root`` or ``--after-dir``):
  1. sw.js VERSION matches ``v<major>-<minor>``.
  2. sw.js VERSION major matches data/manifest.json ``version`` major.
  3. Every SHELL (except "./") and DATA entry exists on disk.
  4. All manifest layers + config/product-keywords.json (when present) are in DATA.
  5. manifest.generatedAt equals max(layer.updatedAt) and matches each data JSON's
     updatedAt and item count (guards against mixed data generations).
  6. If optional sw.js ``DATA_GENERATION`` or manifest.json ``pwaCache`` exist,
     verify they match the computed generation and sw.js VERSION.

Diff checks (when ``--base``/``--target`` or ``--before-dir``/``--after-dir`` are given):
  1. If any SHELL file or sw.js body (excluding VERSION line) changed, sw.js
     VERSION tuple (major, minor) must strictly increase.
  2. If any data file changed, manifest.generatedAt must not move backward.
"""
import argparse
import datetime
import hashlib
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

VERSION_RE = re.compile(r'const\s+VERSION\s*=\s*"([^"]+)"')
VERSION_TUPLE_RE = re.compile(r"^v(\d+)-(\d+)$")
DATA_GEN_RE = re.compile(r'const\s+DATA_GENERATION\s*=\s*"([^"]+)"')
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

LAYER_DATA_PATHS = {
    "plans": "data/plans.json",
    "budgets": "data/budgets.json",
    "bids": "data/bids.json",
    "proposals": "data/proposals.json",
    "council": "data/council/index.json",
}
REQUIRED_DATA_ASSETS = [
    "./data/manifest.json",
    "./data/plans.json",
    "./data/budgets.json",
    "./data/bids.json",
    "./data/proposals.json",
    "./data/council/index.json",
]
DEFAULT_SHELL_FILES = (
    "index.html",
    "assets/app.css",
    "assets/app.js",
    "manifest.webmanifest",
    "assets/icon.svg",
)


def _extract_js_array(text, name):
    m = re.search(rf"const\s+{re.escape(name)}\s*=\s*\[(.*?)\];", text, flags=re.S)
    if not m:
        return None
    return re.findall(r'"([^"]+)"', m.group(1))


def parse_version_tuple(version_str):
    if not isinstance(version_str, str):
        return None
    m = VERSION_TUPLE_RE.match(version_str.strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)))


def parse_sw_text(sw_text):
    vm = VERSION_RE.search(sw_text)
    version = vm.group(1) if vm else None
    dg = DATA_GEN_RE.search(sw_text)
    data_generation = dg.group(1) if dg else None
    shell = _extract_js_array(sw_text, "SHELL")
    data = _extract_js_array(sw_text, "DATA")
    return {
        "version": version,
        "versionTuple": parse_version_tuple(version),
        "dataGeneration": data_generation,
        "shell": shell,
        "data": data,
    }


def parse_sw(sw_path):
    return parse_sw_text(pathlib.Path(sw_path).read_text(encoding="utf-8"))


def _strip_sw_version_line(sw_text):
    return re.sub(
        r'(const\s+VERSION\s*=\s*")[^"]+(")',
        r"\1<VERSION>\2",
        sw_text,
        count=1,
    )


def _parse_manifest_major(manifest_version):
    if not isinstance(manifest_version, str):
        return None
    m = re.match(r"^(\d+)(?:\.\d+)*$", manifest_version.strip())
    return int(m.group(1)) if m else None


def _is_iso_date(val):
    if not isinstance(val, str) or not ISO_DATE_RE.match(val):
        return False
    try:
        datetime.date.fromisoformat(val)
        return True
    except ValueError:
        return False


def compute_data_generation(root=ROOT):
    root = pathlib.Path(root)
    manifest = json.loads((root / "data" / "manifest.json").read_text(encoding="utf-8"))
    layers = manifest.get("layers") or {}
    parts = [f"generatedAt={manifest.get('generatedAt')}"]
    for name in sorted(LAYER_DATA_PATHS):
        layer = layers.get(name) or {}
        parts.append(f"{name}:{layer.get('updatedAt')}:{layer.get('count')}")
    digest = hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()[:8]
    return f"{manifest.get('generatedAt')}:{digest}"


def _norm_rel(entry):
    rel = str(entry).strip()
    if rel.startswith("./"):
        rel = rel[2:]
    return rel


def check_pwa_consistency(root=ROOT):
    """Run static consistency checks between sw.js, data/manifest.json, and data files."""
    root = pathlib.Path(root)
    errors = []
    warnings = []
    info = {}

    sw_path = root / "sw.js"
    manifest_path = root / "data" / "manifest.json"
    if not sw_path.exists():
        errors.append("sw.js missing")
        return errors, warnings, info
    if not manifest_path.exists():
        errors.append("data/manifest.json missing")
        return errors, warnings, info

    sw_info = parse_sw(sw_path)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    info["swVersion"] = sw_info["version"]
    info["manifestVersion"] = manifest.get("version")
    info["manifestGeneratedAt"] = manifest.get("generatedAt")

    if not sw_info["version"] or sw_info["versionTuple"] is None:
        errors.append(f"sw.js: invalid or missing VERSION {sw_info['version']!r} (expected v<major>-<minor>)")

    manifest_major = _parse_manifest_major(manifest.get("version"))
    if manifest_major is None:
        errors.append(f"manifest.json: invalid version {manifest.get('version')!r}")
    elif sw_info["versionTuple"] is not None and sw_info["versionTuple"][0] != manifest_major:
        errors.append(
            f"pwa generation mismatch: sw.js VERSION={sw_info['version']!r} (major={sw_info['versionTuple'][0]}) "
            f"!= manifest.version={manifest.get('version')!r} (major={manifest_major})"
        )

    if sw_info["shell"] is None:
        errors.append("sw.js: SHELL array not found")
    else:
        for entry in sw_info["shell"]:
            if entry == "./":
                if not (root / "index.html").exists():
                    errors.append("sw.js SHELL: './' requires index.html")
                continue
            rel = _norm_rel(entry)
            if not (root / rel).exists():
                errors.append(f"sw.js SHELL: missing file {entry!r}")

    if sw_info["data"] is None:
        errors.append("sw.js: DATA array not found")
    else:
        data_set = set(sw_info["data"])
        for entry in sw_info["data"]:
            rel = _norm_rel(entry)
            if not (root / rel).exists():
                errors.append(f"sw.js DATA: missing file {entry!r}")
        for req in REQUIRED_DATA_ASSETS:
            if req not in data_set:
                errors.append(f"sw.js DATA: missing required cache entry {req!r}")
        if (root / "config" / "product-keywords.json").exists():
            if "./config/product-keywords.json" not in data_set:
                errors.append("sw.js DATA: missing ./config/product-keywords.json")

    layers = manifest.get("layers")
    if not isinstance(layers, dict):
        errors.append("manifest.json: layers must be an object")
        return errors, warnings, info

    layer_dates = []
    for name, rel in LAYER_DATA_PATHS.items():
        m_layer = layers.get(name)
        if not isinstance(m_layer, dict):
            errors.append(f"manifest.json: missing layer {name!r}")
            continue
        m_updated = m_layer.get("updatedAt")
        m_count = m_layer.get("count")
        if not _is_iso_date(m_updated):
            errors.append(f"manifest.layers.{name}: invalid updatedAt {m_updated!r}")
        data_path = root / rel
        if not data_path.exists():
            errors.append(f"data file missing for layer {name!r}: {rel}")
            continue
        payload = json.loads(data_path.read_text(encoding="utf-8"))
        actual_updated = payload.get("updatedAt")
        actual_count = len(payload.get("items") or [])
        if not _is_iso_date(actual_updated):
            errors.append(f"{rel}: invalid updatedAt {actual_updated!r}")
        elif _is_iso_date(m_updated) and actual_updated != m_updated:
            errors.append(
                f"data generation mismatch: {rel} updatedAt={actual_updated!r} != manifest.layers.{name}.updatedAt={m_updated!r}"
            )
        if actual_count != m_count:
            errors.append(
                f"data generation mismatch: {rel} count={actual_count} != manifest.layers.{name}.count={m_count!r}"
            )
        if _is_iso_date(actual_updated):
            layer_dates.append(actual_updated)

    gen_at = manifest.get("generatedAt")
    if not _is_iso_date(gen_at):
        errors.append(f"manifest.json: invalid generatedAt {gen_at!r}")
    elif layer_dates and gen_at != max(layer_dates):
        errors.append(
            f"manifest.json: generatedAt={gen_at!r} != max(layer.updatedAt)={max(layer_dates)!r}"
        )

    computed_gen = compute_data_generation(root) if _is_iso_date(gen_at) else None
    info["dataGeneration"] = computed_gen

    if sw_info["dataGeneration"] is not None and computed_gen is not None:
        if sw_info["dataGeneration"] != computed_gen:
            errors.append(
                f"sw.js DATA_GENERATION={sw_info['dataGeneration']!r} != computed {computed_gen!r}"
            )

    pwa_cache = manifest.get("pwaCache")
    if isinstance(pwa_cache, dict):
        if pwa_cache.get("swVersion") is not None and pwa_cache.get("swVersion") != sw_info["version"]:
            errors.append(
                f"manifest.pwaCache.swVersion={pwa_cache.get('swVersion')!r} != sw.js VERSION={sw_info['version']!r}"
            )
        if pwa_cache.get("dataGeneration") is not None and computed_gen is not None:
            if pwa_cache.get("dataGeneration") != computed_gen:
                errors.append(
                    f"manifest.pwaCache.dataGeneration={pwa_cache.get('dataGeneration')!r} != computed {computed_gen!r}"
                )

    return errors, warnings, info


def _read_file_from_dir(root_dir, rel_path):
    p = pathlib.Path(root_dir) / rel_path
    if not p.exists():
        return None
    return p.read_text(encoding="utf-8")


def _read_file_from_git(ref, rel_path, repo_root):
    res = subprocess.run(
        ["git", "show", f"{ref}:{rel_path}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return None
    return res.stdout


def _shell_rel_paths(sw_info):
    if sw_info and sw_info.get("shell"):
        rels = [_norm_rel(e) for e in sw_info["shell"] if e != "./"]
        return tuple(dict.fromkeys(rels))
    return DEFAULT_SHELL_FILES


def _data_rel_paths(sw_info):
    rels = list(LAYER_DATA_PATHS.values()) + ["data/manifest.json"]
    if sw_info and sw_info.get("data"):
        for e in sw_info["data"]:
            r = _norm_rel(e)
            if r not in rels:
                rels.append(r)
    return tuple(rels)


def check_pwa_diff(before_files, after_files):
    """Verify sw.js VERSION bump on shell/sw changes and non-regressing generatedAt."""
    errors = []
    warnings = []
    info = {}

    old_sw_text = before_files.get("sw.js")
    new_sw_text = after_files.get("sw.js")
    old_sw = parse_sw_text(old_sw_text) if old_sw_text is not None else None
    new_sw = parse_sw_text(new_sw_text) if new_sw_text is not None else None

    shell_paths = tuple(dict.fromkeys(list(_shell_rel_paths(old_sw)) + list(_shell_rel_paths(new_sw))))
    changed_shell = [
        p for p in shell_paths
        if before_files.get(p) != after_files.get(p)
    ]
    sw_body_changed = False
    if old_sw_text is not None and new_sw_text is not None:
        sw_body_changed = _strip_sw_version_line(old_sw_text) != _strip_sw_version_line(new_sw_text)
    elif old_sw_text != new_sw_text:
        sw_body_changed = True

    info["changedShellFiles"] = changed_shell
    info["swBodyChanged"] = sw_body_changed
    info["oldSwVersion"] = old_sw["version"] if old_sw else None
    info["newSwVersion"] = new_sw["version"] if new_sw else None

    if (changed_shell or sw_body_changed) and old_sw and new_sw:
        old_t = old_sw["versionTuple"]
        new_t = new_sw["versionTuple"]
        if old_t is None or new_t is None or not (new_t > old_t):
            reasons = []
            if changed_shell:
                reasons.append(f"shell changed: {', '.join(changed_shell)}")
            if sw_body_changed:
                reasons.append("sw.js body changed")
            errors.append(
                f"sw.js VERSION must strictly increase when {'; '.join(reasons)} "
                f"(before={old_sw['version']!r}, after={new_sw['version']!r})"
            )

    data_paths = tuple(dict.fromkeys(list(_data_rel_paths(old_sw)) + list(_data_rel_paths(new_sw))))
    changed_data = [
        p for p in data_paths
        if before_files.get(p) != after_files.get(p)
    ]
    info["changedDataFiles"] = changed_data

    old_man_text = before_files.get("data/manifest.json")
    new_man_text = after_files.get("data/manifest.json")
    if old_man_text and new_man_text:
        old_gen = json.loads(old_man_text).get("generatedAt")
        new_gen = json.loads(new_man_text).get("generatedAt")
        info["oldGeneratedAt"] = old_gen
        info["newGeneratedAt"] = new_gen
        if _is_iso_date(old_gen) and _is_iso_date(new_gen) and new_gen < old_gen:
            errors.append(
                f"manifest.generatedAt regressed: {old_gen!r} -> {new_gen!r}"
            )

    return errors, warnings, info


def _collect_snapshot_files(reader, sw_info_hint=None):
    files = {}
    sw_text = reader("sw.js")
    files["sw.js"] = sw_text
    sw_info = parse_sw_text(sw_text) if sw_text is not None else sw_info_hint
    paths = set(DEFAULT_SHELL_FILES)
    paths.update(_shell_rel_paths(sw_info))
    paths.update(_data_rel_paths(sw_info))
    paths.add("data/manifest.json")
    paths.add("config/product-keywords.json")
    for rel in sorted(paths):
        files[rel] = reader(rel)
    return files


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Check PWA cache version and data-generation consistency.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--base", help="Base git ref for diff check (e.g. HEAD)")
    parser.add_argument("--target", default="WORKTREE", help="Target git ref or WORKTREE (default: WORKTREE)")
    parser.add_argument("--before-dir", help="Before snapshot directory for diff check")
    parser.add_argument("--after-dir", help="After snapshot directory for diff check")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if bool(args.before_dir) != bool(args.after_dir):
        print("--before-dir and --after-dir must be specified together", file=sys.stderr)
        return 2

    target_root = pathlib.Path(args.after_dir) if args.after_dir else pathlib.Path(args.root)
    errors, warnings, info = check_pwa_consistency(target_root)

    diff_info = None
    if args.before_dir:
        before_files = _collect_snapshot_files(lambda rel: _read_file_from_dir(args.before_dir, rel))
        after_files = _collect_snapshot_files(lambda rel: _read_file_from_dir(args.after_dir, rel))
        d_err, d_warn, diff_info = check_pwa_diff(before_files, after_files)
        errors.extend(d_err)
        warnings.extend(d_warn)
    elif args.base:
        repo_root = pathlib.Path(args.root)
        before_files = _collect_snapshot_files(lambda rel: _read_file_from_git(args.base, rel, repo_root))
        if args.target.upper() == "WORKTREE":
            after_files = _collect_snapshot_files(lambda rel: _read_file_from_dir(repo_root, rel))
        else:
            after_files = _collect_snapshot_files(lambda rel: _read_file_from_git(args.target, rel, repo_root))
        d_err, d_warn, diff_info = check_pwa_diff(before_files, after_files)
        errors.extend(d_err)
        warnings.extend(d_warn)

    if diff_info is not None:
        info["diff"] = diff_info

    if args.format == "json":
        print(json.dumps({
            "ok": not errors,
            "errors": errors,
            "warnings": warnings,
            "info": info,
        }, ensure_ascii=False, indent=2))
    else:
        for w in warnings:
            print("WARN:", w)
        if errors:
            print("FAIL pwa cache consistency")
            for e in errors:
                print("-", e)
        else:
            print(
                f"OK pwa swVersion={info.get('swVersion')} "
                f"manifestVersion={info.get('manifestVersion')} "
                f"dataGeneration={info.get('dataGeneration')}"
            )
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
