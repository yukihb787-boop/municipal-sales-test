#!/usr/bin/env python3
"""Council data conversion, normalization, and index-rebuild helpers.

Single source of truth (F-02):
    The public per-municipality files ``data/council/<cityId>.json`` are the
    canonical source of truth inside this repository. For routine updates
    (municipality x session partial merges that preserve prior manual fixes),
    use ``scripts/patch_council_session.py``.

Role of this script:
    Kept for backwards compatibility, bulk conversion from an external council
    JSON dataset (with strict allowlist filtering so internal fields such as
    ``inferences`` or ``contentHash`` never leak), and round-trip idempotency
    verification. All writes go through a staging batch + atomic replace, and
    ``data/manifest.json`` is synchronized via ``sync_manifest.build_manifest``
    so ``generatedAt`` is always ``max(layer.updatedAt)`` (never rolls back).

Usage:
    python3 scripts/build_council_data.py [--root <repo>] <source council json>
"""
import argparse
import collections
import hashlib
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from app_meta import (  # noqa: E402
    CITIES,
    CITY_NAMES,
    COUNCIL_STATUSES as STATUSES,
    PASCO_FIELD_ALIASES,
    VALID_PASCO_FIELDS,
)
from atomic_io import StagingBatch  # noqa: E402
from council_loader import (  # noqa: E402
    COUNCIL_DETAIL_FORMAT,
    COUNCIL_DETAIL_SCHEMA_VERSION,
    DETAIL_FIELDS,
    INDEX_FIELDS,
    PUBLIC_FIELDS,
    build_delta_city_payload,
    is_delta_city_payload,
    load_merged_council_by_city,
    merge_council_item,
    project_detail_item,
    project_index_item,
)
from sync_manifest import build_manifest  # noqa: E402

SESSION_KEY_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")

# progress (21 source variants) -> filter bucket. Display keeps the original.
PROGRESS_BUCKETS = {
    "未確認": "未確認",
    "検討": "検討",
    "検討中": "検討",
    "検討段階": "検討",
    "協議": "検討",
    "協議中": "検討",
    "動向注視": "検討",
    "要望継続": "検討",
    "推進": "推進・進行",
    "進行中": "推進・進行",
    "実施中": "推進・進行",
    "継続": "推進・進行",
    "継続推進": "推進・進行",
    "段階的推進": "推進・進行",
    "試行": "推進・進行",
    "準備中": "推進・進行",
    "予算計上": "予算・発注",
    "発注中": "予算・発注",
    "見送り": "困難・見送り",
    "現時点では困難": "困難・見送り",
    "記載あり（市の姿勢参照）": "記載あり",
}

WITHDRAWN_KEYWORDS = (
    "質問取り消し",
    "質問取り下げ",
    "質問取り止め",
    "取り消したため",
    "取り下げのため",
    "取り止めたため",
)


def make_council_id(city_id, session, meeting_date, theme, seq=0):
    """Deterministic ID rule for newly added council items (SHA-256 prefix 10)."""
    date_part = meeting_date.replace("-", "") if meeting_date else "undated"
    raw = f"{city_id}|{session}|{date_part}|{(theme or '').strip()}|{seq}"
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:10]
    return f"{city_id}_{date_part}_{digest}"


def normalize_pasco_fields(fields, item_id="?"):
    """Normalize legacy pascoFields aliases and validate against the 5 canonical values."""
    if fields is None:
        return None
    if not isinstance(fields, list):
        raise ValueError(f"pascoFields must be a list on {item_id}")
    out = []
    for raw in fields:
        mapped = PASCO_FIELD_ALIASES.get(raw, raw)
        if mapped not in VALID_PASCO_FIELDS:
            raise ValueError(f"invalid pascoField {raw!r} on {item_id}")
        if mapped not in out:
            out.append(mapped)
    return out


def session_keys(items, default_session_key=None):
    """Map (cityId, session) -> 'YYYY-MM' from majority meeting month or explicit key.

    Session labels vary per city; meeting dates are the primary anchor. When
    every item in a group is undated (``meetingDate: null``), an explicit
    ``sessionKey`` on the item or ``default_session_key`` is accepted instead
    of crashing.
    """
    months = collections.defaultdict(collections.Counter)
    explicit = {}
    groups = set()
    for item in items:
        group = (item["cityId"], item["session"])
        groups.add(group)
        if item.get("meetingDate"):
            months[group][item["meetingDate"][:7]] += 1
        sk = item.get("sessionKey")
        if isinstance(sk, str) and SESSION_KEY_RE.match(sk):
            explicit.setdefault(group, sk)
    keys = {}
    for group in groups:
        if group in months:
            keys[group] = months[group].most_common(1)[0][0]
        elif group in explicit:
            keys[group] = explicit[group]
        elif isinstance(default_session_key, str) and SESSION_KEY_RE.match(default_session_key):
            keys[group] = default_session_key
    return keys


def normalize_council_item(item, session_key=None, default_session_key=None, preserve_absent_optional=False):
    """Validate, normalize, and allowlist-filter one council item dict."""
    if item.get("status") not in STATUSES:
        raise ValueError(f"bad status: {item.get('id')} {item.get('status')}")
    if item.get("cityId") not in CITY_NAMES:
        raise ValueError(f"bad cityId: {item.get('id')} {item.get('cityId')}")
    if not item.get("officialUrl"):
        raise ValueError(f"missing officialUrl: {item.get('id')}")
    progress = item.get("progress") or "未確認"
    if progress not in PROGRESS_BUCKETS:
        raise ValueError(f"unmapped progress {progress!r} on {item.get('id')}")

    resolved_sk = session_key or item.get("sessionKey") or default_session_key
    if not isinstance(resolved_sk, str) or not SESSION_KEY_RE.match(resolved_sk):
        raise ValueError(f"cannot derive sessionKey for {(item.get('cityId'), item.get('session'))}")

    enriched = dict(item)
    enriched["sessionKey"] = resolved_sk
    enriched["progress"] = progress
    enriched["progressBucket"] = PROGRESS_BUCKETS[progress]
    if enriched.get("stance") == "未確認。":
        enriched["stance"] = "未確認"
    if "pascoFields" in enriched and enriched["pascoFields"] is not None:
        enriched["pascoFields"] = normalize_pasco_fields(enriched["pascoFields"], item_id=enriched.get("id"))

    # Withdrawn/cancelled questions have no answer to chase. Flag them
    # explicitly and normalize progress to 未確認 (consistent across all scripts).
    # Omit default values (closed=None, category="general-question") to keep JSON compact.
    text = (enriched.get("answerSummary") or "") + " ".join(
        enriched.get("unknowns") or [])
    if any(k in text for k in WITHDRAWN_KEYWORDS):
        enriched["closed"] = "withdrawn"
        enriched["progress"] = "未確認"
        enriched["progressBucket"] = "未確認"
    else:
        enriched.pop("closed", None)

    if enriched.get("category") in (None, "", "general-question"):
        enriched.pop("category", None)

    if preserve_absent_optional:
        always_present = (set(INDEX_FIELDS) - {"closed"}) | {
            "answererRole", "stance", "facts", "unknowns",
            "officialUrl", "sourceTitle", "retrievedAt",
        }
        return {
            field: enriched.get(field)
            for field in PUBLIC_FIELDS
            if (field in always_present and field != "category") or field in enriched
        }
    return {
        field: enriched.get(field)
        for field in PUBLIC_FIELDS
        if field not in ("closed", "category") or field in enriched
    }


_project_index_item = project_index_item


def sort_council_items(items):
    """Newest first; undated items last within their session."""
    return sorted(
        items,
        key=lambda i: (i["sessionKey"], i["meetingDate"] or "", i["id"]),
        reverse=True,
    )


def convert(items, default_session_key=None):
    keys = session_keys(items, default_session_key=default_session_key)
    public = []
    for item in items:
        group = (item["cityId"], item["session"])
        if group not in keys:
            raise ValueError(f"cannot derive sessionKey for {group}")
        public.append(normalize_council_item(item, session_key=keys[group]))
    return sort_council_items(public)


def counts(items, cities=None):
    city_list = cities if cities is not None else CITIES
    return {
        "total": len(items),
        "byStatus": dict(collections.Counter(i["status"] for i in items)),
        "byCity": {city: sum(1 for i in items if i["cityId"] == city)
                   for city, _ in city_list},
        "bySessionKey": dict(sorted(
            collections.Counter(i["sessionKey"] for i in items).items())),
    }


def rebuild_index_from_public(root=ROOT, updated_at=None, city_payload_overrides=None):
    """Build index.json from public ``data/council/<cityId>.json`` files (delta or legacy).

    ``city_payload_overrides`` allows computing the index inside a staging pass
    before committing updated city files to disk.
    """
    root = pathlib.Path(root)
    _, city_entries, merged_by_city = load_merged_council_by_city(
        root,
        city_payload_overrides=city_payload_overrides,
    )
    if not city_entries:
        city_entries = [{"cityId": c, "name": n} for c, n in CITIES]
    city_tuples = [(c["cityId"], c["name"]) for c in city_entries]

    all_items = []
    city_dates = []
    for cid, _ in city_tuples:
        payload = merged_by_city.get(cid)
        if not payload:
            continue
        if payload.get("updatedAt"):
            city_dates.append(payload["updatedAt"])
        all_items.extend(payload.get("items") or [])

    sorted_items = sort_council_items(all_items)
    ids = [i["id"] for i in sorted_items]
    if len(set(ids)) != len(ids):
        dups = sorted(k for k, v in collections.Counter(ids).items() if v > 1)
        raise ValueError(f"duplicate council ids across cities: {dups[:10]}")

    resolved_updated = updated_at or (max(city_dates) if city_dates else None)
    summary = counts(sorted_items, cities=city_tuples)
    index = {
        "updatedAt": resolved_updated,
        "counts": summary,
        "cities": city_entries,
        "items": [project_index_item(item) for item in sorted_items],
    }
    return index, summary


def _parse_args(argv):
    parser = argparse.ArgumentParser(description="Convert external council JSON to public files (compat/bulk tool).")
    parser.add_argument("source", help="Path to source council JSON")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--default-session-key", help="Fallback YYYY-MM for all-undated session groups")
    return parser.parse_args(argv)


def main(argv=None):
    raw_argv = sys.argv[1:] if argv is None else list(argv)
    # Preserve legacy signature when called programmatically with argv including program name.
    if raw_argv and raw_argv[0].endswith(".py"):
        raw_argv = raw_argv[1:]
    if not raw_argv:
        print(__doc__)
        return 2
    args = _parse_args(raw_argv)
    root = pathlib.Path(args.root)
    source = json.loads(pathlib.Path(args.source).read_text(encoding="utf-8"))
    items = source["items"]
    public = convert(items, default_session_key=args.default_session_key)
    if len(public) != len(items):
        raise ValueError("count mismatch after conversion")
    ids = [i["id"] for i in public]
    if len(set(ids)) != len(ids):
        raise ValueError("duplicate council ids")

    source_updated = source.get("updatedAt")
    summary = counts(public)
    index = {
        "updatedAt": source_updated,
        "counts": summary,
        "cities": [{"cityId": c, "name": n} for c, n in CITIES],
        "items": [_project_index_item(item) for item in public],
    }

    with StagingBatch(root) as batch:
        size_overrides = {}
        idx_text = json.dumps(index, ensure_ascii=False, indent=1) + "\n"
        batch.stage_text("data/council/index.json", idx_text)
        size_overrides["data/council/index.json"] = len(idx_text.encode("utf-8"))
        for city, name in CITIES:
            city_items = [i for i in public if i["cityId"] == city]
            payload = build_delta_city_payload(
                city, name, source_updated, counts(city_items), city_items
            )
            city_text = json.dumps(payload, ensure_ascii=False, indent=1) + "\n"
            city_rel = f"data/council/{city}.json"
            batch.stage_text(city_rel, city_text)
            size_overrides[city_rel] = len(city_text.encode("utf-8"))
        manifest = build_manifest(
            root=root,
            council_index=index,
            file_size_overrides=size_overrides,
        )
        batch.stage_json("data/manifest.json", manifest, indent=1)
        batch.commit()

    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
