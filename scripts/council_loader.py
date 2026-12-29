#!/usr/bin/env python3
"""Shared loader, projector, and merger for council index + delta detail files.

The canonical public representation of council records is split across:
  - ``data/council/index.json``: ``INDEX_FIELDS`` (13 fields, loaded up front)
  - ``data/council/<cityId>.json`` (schemaVersion 2, format="delta"):
    ``DETAIL_FIELDS`` (10 fields: ``id`` + detail-only fields)

Combining ``index.json`` and delta detail records reproduces every public
record (``PUBLIC_FIELDS``, 22 fields) losslessly. Legacy full-record city
files (without ``format: "delta"``) are also supported for backwards
compatibility when comparing against older git commits or test fixtures.
"""
import json
import pathlib

# Fields that may appear on the public site (official facts + summaries).
PUBLIC_FIELDS = [
    "id", "cityId", "meetingDate", "session", "sessionKey", "category",
    "theme", "questionSummary", "answerSummary", "answererRole", "stance",
    "progress", "progressBucket", "pascoFields", "facts", "unknowns", "closed",
    "officialUrl", "sources", "sourceTitle", "retrievedAt", "status",
]
# Slim subset loaded up front for cross-city search.
INDEX_FIELDS = [
    "id", "cityId", "meetingDate", "session", "sessionKey", "theme",
    "questionSummary", "answerSummary", "progress", "progressBucket",
    "pascoFields", "status", "closed",
]
# Delta subset stored per municipality (id + detail-only fields).
DETAIL_FIELDS = [
    "id", "category", "answererRole", "stance", "facts", "unknowns",
    "officialUrl", "sources", "sourceTitle", "retrievedAt",
]

COUNCIL_DETAIL_SCHEMA_VERSION = 2
COUNCIL_DETAIL_FORMAT = "delta"


def is_delta_city_payload(payload):
    """Return True if a per-city council JSON payload uses the delta format."""
    return isinstance(payload, dict) and payload.get("format") == COUNCIL_DETAIL_FORMAT


def project_index_item(item):
    """Project a council item to INDEX_FIELDS, omitting closed when absent/null."""
    return {
        field: item.get(field)
        for field in INDEX_FIELDS
        if field != "closed" or item.get("closed") is not None
    }


def project_detail_item(item):
    """Project a council item to DETAIL_FIELDS, omitting default category and absent optional keys."""
    out = {}
    for field in DETAIL_FIELDS:
        if field not in item:
            continue
        if field == "category" and item.get(field) in (None, "", "general-question"):
            continue
        out[field] = item[field]
    return out


def merge_council_item(index_item, detail_item, prefer_index_shared=False):
    """Merge an index record and a detail (delta or legacy full) record.

    Key order follows ``PUBLIC_FIELDS`` with any extra keys appended so leak
    checks in validators continue to see unexpected fields.
    """
    if prefer_index_shared:
        raw = dict(detail_item or {})
        raw.update(index_item or {})
    else:
        raw = dict(index_item or {})
        raw.update(detail_item or {})
    out = {}
    for field in PUBLIC_FIELDS:
        if field in raw:
            out[field] = raw[field]
    for field, val in raw.items():
        if field not in out:
            out[field] = val
    return out


def merge_council_maps(council_index, council_details_map, prefer_index_shared=False):
    """Build ``{id: merged_item}`` from ``council_index`` and ``{cityId: payload}``."""
    idx_by_id = {}
    for it in ((council_index or {}).get("items") or []):
        if isinstance(it, dict) and it.get("id"):
            idx_by_id[it["id"]] = it

    detail_by_id = {}
    detail_is_delta = {}
    for payload in (council_details_map or {}).values():
        if not isinstance(payload, dict):
            continue
        is_delta = is_delta_city_payload(payload)
        for it in (payload.get("items") or []):
            if isinstance(it, dict) and it.get("id"):
                detail_by_id[it["id"]] = it
                detail_is_delta[it["id"]] = is_delta

    merged = {}
    for iid in idx_by_id:
        if iid in detail_by_id:
            if prefer_index_shared or detail_is_delta.get(iid):
                merged[iid] = merge_council_item(
                    idx_by_id[iid],
                    detail_by_id[iid],
                    prefer_index_shared=prefer_index_shared,
                )
            else:
                merged[iid] = dict(detail_by_id[iid])
        else:
            merged[iid] = dict(idx_by_id[iid])
    for iid, dit in detail_by_id.items():
        if iid not in merged:
            merged[iid] = dict(dit)
    return merged


def build_delta_city_payload(city_id, name, updated_at, city_counts, full_items):
    """Build a schemaVersion=2 delta per-city council JSON payload."""
    return {
        "schemaVersion": COUNCIL_DETAIL_SCHEMA_VERSION,
        "format": COUNCIL_DETAIL_FORMAT,
        "cityId": city_id,
        "name": name,
        "updatedAt": updated_at,
        "counts": city_counts,
        "items": [project_detail_item(it) for it in full_items],
    }


def load_merged_council_by_city(root, city_entries=None, city_payload_overrides=None):
    """Load and merge council index + per-city files under ``root``.

    Returns ``(index_payload, resolved_city_entries, merged_by_city)`` where
    ``merged_by_city[cid]`` is a dict ``{"cityId", "name", "updatedAt",
    "counts", "format", "items"}`` with full merged items.
    """
    root = pathlib.Path(root)
    overrides = city_payload_overrides or {}
    index_path = root / "data" / "council" / "index.json"
    if index_path.exists():
        index_payload = json.loads(index_path.read_text(encoding="utf-8"))
    else:
        index_payload = None

    if city_entries is not None:
        resolved_entries = list(city_entries)
    elif isinstance(index_payload, dict) and index_payload.get("cities"):
        resolved_entries = list(index_payload["cities"])
    else:
        resolved_entries = []

    idx_by_id = {}
    if isinstance(index_payload, dict):
        for it in (index_payload.get("items") or []):
            if isinstance(it, dict) and it.get("id"):
                idx_by_id[it["id"]] = it

    merged_by_city = {}
    for entry in resolved_entries:
        cid = entry["cityId"]
        if cid in overrides:
            payload = overrides[cid]
        else:
            payload = json.loads((root / "data" / "council" / f"{cid}.json").read_text(encoding="utf-8"))
        raw_items = payload.get("items") or []
        merged_items = []
        for it in raw_items:
            iid = it.get("id")
            idx_item = idx_by_id.get(iid) if iid else None
            if is_delta_city_payload(payload):
                merged_items.append(merge_council_item(idx_item, it))
            else:
                merged_items.append(dict(it))
        merged_by_city[cid] = {
            "cityId": payload.get("cityId", cid),
            "name": payload.get("name", entry.get("name", cid)),
            "updatedAt": payload.get("updatedAt"),
            "counts": payload.get("counts"),
            "format": payload.get("format"),
            "schemaVersion": payload.get("schemaVersion"),
            "items": merged_items,
        }
    return index_payload, resolved_entries, merged_by_city
