#!/usr/bin/env python3
"""Shared loader, projector, template compressor, and merger for split bids data.

The canonical public representation of bid records is split across:
  - ``data/bids/index.json`` (schemaVersion 2, format="index"):
    search/list/card/MD-essential fields (``INDEX_FIELDS``) + ``exceptions[]``
  - ``data/bids/<cityId>.json`` (schemaVersion 2, format="delta"):
    detail-only fields (``participants``, ``verificationNote``, ``directLinkReason``,
    ``sources``, ``projectNo``, ``deletionReason``) with per-city ``templates``
    deduplication for repeated boilerplate strings/source objects.

Combining ``index.json`` and per-city delta detail files reproduces every
full bid record losslessly. Legacy monolithic ``data/bids.json`` is also
supported for backwards compatibility when comparing against older git commits
or synthetic test fixtures.
"""
import collections
import json
import pathlib
import subprocess

BIDS_INDEX_REL = pathlib.Path("data") / "bids" / "index.json"
BIDS_LEGACY_REL = pathlib.Path("data") / "bids.json"
BIDS_DETAIL_SCHEMA_VERSION = 2
BIDS_INDEX_FORMAT = "index"
BIDS_DETAIL_FORMAT = "delta"

INDEX_FIELDS = (
    "recordKey",
    "controlNo",
    "cityId",
    "category",
    "openDate",
    "title",
    "office",
    "winner",
    "winnerCorpNo",
    "amount",
    "priceBasis",
    "contractStatus",
    "officialUrl",
    "verificationStatus",
    "directLinkStatus",
    "amountBasis",
    "participantsCount",
    "participantsIncomplete",
    "dataQualityFlag",
    "deletionRecommended",
)

DETAIL_FIELDS = (
    "recordKey",
    "controlNo",
    "projectNo",
    "participants",
    "verificationNote",
    "directLinkReason",
    "sources",
    "taxType",
    "estimatedPrice",
    "deletionReason",
)

DETAIL_REF_FIELDS = (
    "verificationNoteRef",
    "directLinkReasonRef",
    "sourceRefs",
)

DETAIL_STORAGE_FIELDS = frozenset(DETAIL_FIELDS) | frozenset(DETAIL_REF_FIELDS)
INDEX_FIELDS_SET = frozenset(INDEX_FIELDS)

FULL_FIELD_ORDER = (
    "recordKey",
    "controlNo",
    "projectNo",
    "cityId",
    "category",
    "openDate",
    "title",
    "office",
    "winner",
    "winnerCorpNo",
    "amount",
    "priceBasis",
    "contractStatus",
    "officialUrl",
    "participants",
    "participantsIncomplete",
    "verificationStatus",
    "verificationNote",
    "directLinkStatus",
    "directLinkReason",
    "sources",
    "amountBasis",
    "taxType",
    "estimatedPrice",
    "dataQualityFlag",
    "deletionRecommended",
    "deletionReason",
)


def has_split_bids(root):
    """Return True if ``root`` uses split ``data/bids/index.json`` format."""
    return (pathlib.Path(root) / BIDS_INDEX_REL).exists()


def get_bids_index_rel(root):
    """Return relative POSIX path to the bids index file (split or legacy)."""
    if has_split_bids(root):
        return BIDS_INDEX_REL.as_posix()
    return BIDS_LEGACY_REL.as_posix()


def is_split_bids_index(payload):
    return isinstance(payload, dict) and payload.get("format") == BIDS_INDEX_FORMAT


def is_delta_bids_city_payload(payload):
    return isinstance(payload, dict) and payload.get("format") == BIDS_DETAIL_FORMAT


def project_bid_index_item(full_item):
    """Project a full bid item to ``INDEX_FIELDS`` for ``data/bids/index.json``."""
    out = {}
    for field in INDEX_FIELDS:
        if field == "participantsCount":
            pts = full_item.get("participants")
            if isinstance(pts, list):
                if len(pts) > 0:
                    out["participantsCount"] = len(pts)
            elif isinstance(full_item.get("participantsCount"), int) and not isinstance(full_item.get("participantsCount"), bool):
                if full_item["participantsCount"] > 0:
                    out["participantsCount"] = full_item["participantsCount"]
            continue
        if field not in full_item:
            continue
        val = full_item[field]
        if field == "participantsIncomplete" and not val:
            continue
        if field in ("dataQualityFlag", "deletionRecommended") and not val:
            continue
        out[field] = val
    return out


def expand_bid_detail_item(detail_item, templates=None):
    """Expand template references in a delta bid detail item."""
    if not isinstance(detail_item, dict):
        return {}
    tpl = templates if isinstance(templates, dict) else {}
    vn_map = tpl.get("verificationNotes") if isinstance(tpl.get("verificationNotes"), dict) else {}
    dlr_map = tpl.get("directLinkReasons") if isinstance(tpl.get("directLinkReasons"), dict) else {}
    src_map = tpl.get("sources") if isinstance(tpl.get("sources"), dict) else {}

    out = {}
    for k, v in detail_item.items():
        if k == "verificationNoteRef":
            if v in vn_map:
                out["verificationNote"] = vn_map[v]
        elif k == "directLinkReasonRef":
            if v in dlr_map:
                out["directLinkReason"] = dlr_map[v]
        elif k == "sourceRefs":
            if isinstance(v, list):
                resolved = []
                for entry in v:
                    if isinstance(entry, str) and entry in src_map:
                        resolved.append(dict(src_map[entry]))
                    elif isinstance(entry, dict):
                        resolved.append(dict(entry))
                out["sources"] = resolved
        elif k == "sources":
            if isinstance(v, list):
                resolved = []
                for entry in v:
                    if isinstance(entry, str) and entry in src_map:
                        resolved.append(dict(src_map[entry]))
                    elif isinstance(entry, dict):
                        resolved.append(dict(entry))
                out["sources"] = resolved
            else:
                out["sources"] = v
        else:
            out[k] = v
    return out


def merge_bid_item(index_item, detail_item=None, templates=None):
    """Merge an index bid item and a delta detail item into a full bid record."""
    raw = {}
    if isinstance(index_item, dict):
        for k, v in index_item.items():
            if k == "participantsCount":
                continue
            raw[k] = v
    if isinstance(detail_item, dict):
        expanded = expand_bid_detail_item(detail_item, templates=templates)
        raw.update(expanded)

    out = {}
    for field in FULL_FIELD_ORDER:
        if field in raw:
            out[field] = raw[field]
    for field, val in raw.items():
        if field not in out:
            out[field] = val
    return out


def _canon_source_key(src):
    return json.dumps(src, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def build_delta_bid_city_payload(city_id, name, updated_at, full_items):
    """Build a schemaVersion=2 delta per-city bid JSON payload with template dedup."""
    vn_counts = collections.Counter()
    dlr_counts = collections.Counter()
    src_counts = collections.Counter()
    src_by_key = {}

    for it in full_items:
        vn = it.get("verificationNote")
        if isinstance(vn, str) and len(vn) >= 24:
            vn_counts[vn] += 1
        dlr = it.get("directLinkReason")
        if isinstance(dlr, str) and len(dlr) >= 24:
            dlr_counts[dlr] += 1
        for src in it.get("sources") or []:
            if isinstance(src, dict):
                sk = _canon_source_key(src)
                src_counts[sk] += 1
                if sk not in src_by_key:
                    src_by_key[sk] = src

    vn_to_ref = {}
    vn_templates = {}
    for idx, (val, cnt) in enumerate(
        sorted(((v, c) for v, c in vn_counts.items() if c >= 2), key=lambda x: (-x[1], x[0]))
    ):
        ref = f"vn_{idx}"
        vn_to_ref[val] = ref
        vn_templates[ref] = val

    dlr_to_ref = {}
    dlr_templates = {}
    for idx, (val, cnt) in enumerate(
        sorted(((v, c) for v, c in dlr_counts.items() if c >= 2), key=lambda x: (-x[1], x[0]))
    ):
        ref = f"dlr_{idx}"
        dlr_to_ref[val] = ref
        dlr_templates[ref] = val

    src_key_to_ref = {}
    src_templates = {}
    for idx, (sk, cnt) in enumerate(
        sorted(((k, c) for k, c in src_counts.items() if c >= 2), key=lambda x: (-x[1], x[0]))
    ):
        ref = f"src_{idx}"
        src_key_to_ref[sk] = ref
        src_templates[ref] = src_by_key[sk]

    templates = {}
    if vn_templates:
        templates["verificationNotes"] = vn_templates
    if dlr_templates:
        templates["directLinkReasons"] = dlr_templates
    if src_templates:
        templates["sources"] = src_templates

    det_items = []
    for it in full_items:
        row = {}
        if "recordKey" in it:
            row["recordKey"] = it["recordKey"]
        if "controlNo" in it:
            row["controlNo"] = it["controlNo"]
        if "projectNo" in it and it["projectNo"] is not None:
            row["projectNo"] = it["projectNo"]
        if "participants" in it and it["participants"] is not None:
            row["participants"] = it["participants"]
        if "verificationNote" in it:
            vn = it["verificationNote"]
            if isinstance(vn, str) and vn in vn_to_ref:
                row["verificationNoteRef"] = vn_to_ref[vn]
            else:
                row["verificationNote"] = vn
        if "directLinkReason" in it:
            dlr = it["directLinkReason"]
            if isinstance(dlr, str) and dlr in dlr_to_ref:
                row["directLinkReasonRef"] = dlr_to_ref[dlr]
            else:
                row["directLinkReason"] = dlr
        if "sources" in it:
            srcs = it["sources"]
            if isinstance(srcs, list) and srcs and src_key_to_ref:
                encoded = []
                used_ref = False
                for s in srcs:
                    if isinstance(s, dict):
                        sk = _canon_source_key(s)
                        if sk in src_key_to_ref:
                            encoded.append(src_key_to_ref[sk])
                            used_ref = True
                            continue
                    encoded.append(s)
                if used_ref:
                    row["sourceRefs"] = encoded
                else:
                    row["sources"] = srcs
            else:
                row["sources"] = srcs
        if "deletionReason" in it and it["deletionReason"] is not None:
            row["deletionReason"] = it["deletionReason"]
        if "taxType" in it and it["taxType"] is not None:
            row["taxType"] = it["taxType"]
        if "estimatedPrice" in it and it["estimatedPrice"] is not None:
            row["estimatedPrice"] = it["estimatedPrice"]
        det_items.append(row)

    payload = {
        "schemaVersion": BIDS_DETAIL_SCHEMA_VERSION,
        "format": BIDS_DETAIL_FORMAT,
        "cityId": city_id,
        "name": name,
        "updatedAt": updated_at,
        "counts": {
            "total": len(det_items),
        },
        "templates": templates,
        "items": det_items,
    }
    return payload


def compute_bids_counts(items, city_ids=None):
    by_city_counter = collections.Counter(it.get("cityId") for it in items if isinstance(it, dict))
    if city_ids:
        by_city = {cid: by_city_counter.get(cid, 0) for cid in city_ids}
        for cid, cnt in sorted(by_city_counter.items()):
            if cid and cid not in by_city:
                by_city[cid] = cnt
    else:
        by_city = dict(sorted((k, v) for k, v in by_city_counter.items() if k))
    by_ver = dict(sorted(collections.Counter(
        it.get("verificationStatus") for it in items if isinstance(it, dict) and it.get("verificationStatus")
    ).items()))
    return {
        "total": len(items),
        "byCity": by_city,
        "byVerificationStatus": by_ver,
    }


def get_bid_key(bid):
    """Return canonical unique bid key (``recordKey`` preferred, fallback ``controlNo``)."""
    if not isinstance(bid, dict):
        return ""
    rkey = bid.get("recordKey")
    if isinstance(rkey, str) and rkey.strip():
        return rkey.strip()
    cno = bid.get("controlNo")
    if isinstance(cno, str) and cno.strip():
        return cno.strip()
    return ""


def build_bid_lookup(items):
    """Build ``(by_rkey, by_cno_list)`` lookup structures for bid references."""
    by_rkey = {}
    by_cno_list = collections.defaultdict(list)
    for b in items or []:
        if not isinstance(b, dict):
            continue
        rkey = b.get("recordKey")
        if isinstance(rkey, str) and rkey.strip():
            by_rkey[rkey.strip()] = b
        cno = b.get("controlNo")
        if isinstance(cno, str) and cno.strip():
            by_cno_list[cno.strip()].append(b)
    return by_rkey, dict(by_cno_list)


def resolve_bid_ref(ref, by_rkey, by_cno_list, city_id=None):
    """Resolve a bid reference (``recordKey`` preferred, ``controlNo`` fallback).

    Returns ``None`` if not found or if a ``controlNo`` matches multiple bids
    even after filtering by ``city_id``.
    """
    if not isinstance(ref, str) or not ref.strip():
        return None
    key = ref.strip()
    if key in by_rkey:
        return by_rkey[key]
    candidates = by_cno_list.get(key) or []
    if len(candidates) == 1:
        return candidates[0]
    if len(candidates) > 1 and city_id:
        city_hits = [b for b in candidates if b.get("cityId") == city_id]
        if len(city_hits) == 1:
            return city_hits[0]
    return None


def is_ambiguous_bid_ref(ref, by_rkey, by_cno_list, city_id=None):
    """Return True if ``ref`` is a ``controlNo`` matching multiple bids unambiguously unresolved."""
    if not isinstance(ref, str) or not ref.strip():
        return False
    key = ref.strip()
    if key in by_rkey:
        return False
    candidates = by_cno_list.get(key) or []
    if len(candidates) <= 1:
        return False
    return resolve_bid_ref(key, by_rkey, by_cno_list, city_id=city_id) is None


def build_bids_index_payload(updated_at, reconciled_at, exceptions, cities, full_items, deleted_records=None):
    """Build ``data/bids/index.json`` payload from full bid items."""
    city_entries = [{"cityId": cid, "name": cname} for cid, cname in cities]
    city_ids = [cid for cid, _ in cities]
    payload = {
        "schemaVersion": BIDS_DETAIL_SCHEMA_VERSION,
        "format": BIDS_INDEX_FORMAT,
        "updatedAt": updated_at,
        "reconciledAt": reconciled_at,
        "counts": compute_bids_counts(full_items, city_ids=city_ids),
        "cities": city_entries,
        "exceptions": list(exceptions or []),
        "deletedRecords": list(deleted_records or []),
        "items": [project_bid_index_item(it) for it in full_items],
    }
    return payload


def split_bids_payload(bids_payload, cities):
    """Split a full bids payload dict into ``(index_payload, {cityId: city_payload})``."""
    updated_at = bids_payload.get("updatedAt")
    reconciled_at = bids_payload.get("reconciledAt")
    exceptions = bids_payload.get("exceptions") or []
    deleted_records = bids_payload.get("deletedRecords") or []
    full_items = bids_payload.get("items") or []

    index_payload = build_bids_index_payload(
        updated_at=updated_at,
        reconciled_at=reconciled_at,
        exceptions=exceptions,
        cities=cities,
        full_items=full_items,
        deleted_records=deleted_records,
    )

    by_city = collections.defaultdict(list)
    for it in full_items:
        cid = it.get("cityId")
        if cid:
            by_city[cid].append(it)

    city_payloads = {}
    for cid, cname in cities:
        city_payloads[cid] = build_delta_bid_city_payload(
            city_id=cid,
            name=cname,
            updated_at=updated_at,
            full_items=by_city.get(cid, []),
        )
    return index_payload, city_payloads


def _merge_split_bids(index_payload, detail_payloads_map):
    detail_by_key = {}
    detail_by_cno = {}
    for payload in (detail_payloads_map or {}).values():
        if not isinstance(payload, dict):
            continue
        templates = payload.get("templates") if isinstance(payload.get("templates"), dict) else None
        for dit in payload.get("items") or []:
            if not isinstance(dit, dict):
                continue
            rk = dit.get("recordKey")
            cno = dit.get("controlNo")
            if rk:
                detail_by_key[rk] = (dit, templates)
            if cno:
                detail_by_cno[cno] = (dit, templates)

    merged_items = []
    for idx_it in (index_payload.get("items") or []):
        if not isinstance(idx_it, dict):
            continue
        rk = idx_it.get("recordKey")
        cno = idx_it.get("controlNo")
        pair = detail_by_key.get(rk) if rk else None
        if pair is None and cno:
            pair = detail_by_cno.get(cno)
        if pair is not None:
            dit, tpl = pair
            merged_items.append(merge_bid_item(idx_it, dit, templates=tpl))
        else:
            merged_items.append(merge_bid_item(idx_it, None))

    out = {
        "updatedAt": index_payload.get("updatedAt"),
        "reconciledAt": index_payload.get("reconciledAt"),
        "exceptions": list(index_payload.get("exceptions") or []),
        "deletedRecords": list(index_payload.get("deletedRecords") or []),
        "items": merged_items,
    }
    if index_payload.get("cities") is not None:
        out["cities"] = index_payload["cities"]
    if index_payload.get("counts") is not None:
        out["counts"] = index_payload["counts"]
    return out


def _read_json_optional(path):
    p = pathlib.Path(path)
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def load_bids_index_only(root):
    """Load only ``data/bids/index.json`` (or fallback ``data/bids.json``)."""
    root = pathlib.Path(root)
    idx_path = root / BIDS_INDEX_REL
    if idx_path.exists():
        return json.loads(idx_path.read_text(encoding="utf-8"))
    leg_path = root / BIDS_LEGACY_REL
    if leg_path.exists():
        return json.loads(leg_path.read_text(encoding="utf-8"))
    return None


def load_bids_merged(root, detail_overrides=None):
    """Load full merged bids payload from split ``data/bids/*`` or legacy ``data/bids.json``."""
    root = pathlib.Path(root)
    idx_path = root / BIDS_INDEX_REL
    if idx_path.exists():
        index_payload = json.loads(idx_path.read_text(encoding="utf-8"))
        overrides = detail_overrides or {}
        detail_map = {}
        cities = index_payload.get("cities") or []
        city_ids = [c["cityId"] for c in cities if isinstance(c, dict) and c.get("cityId")]
        if not city_ids:
            city_ids = sorted({
                it.get("cityId")
                for it in (index_payload.get("items") or [])
                if isinstance(it, dict) and it.get("cityId")
            })
        for cid in city_ids:
            if cid in overrides:
                detail_map[cid] = overrides[cid]
            else:
                det = _read_json_optional(root / "data" / "bids" / f"{cid}.json")
                if isinstance(det, dict):
                    detail_map[cid] = det
        return _merge_split_bids(index_payload, detail_map)

    leg_path = root / BIDS_LEGACY_REL
    if leg_path.exists():
        return json.loads(leg_path.read_text(encoding="utf-8"))
    return None


def _read_json_from_git(ref, rel_path, repo_root):
    res = subprocess.run(
        ["git", "show", f"{ref}:{rel_path}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return None
    return json.loads(res.stdout)


def load_bids_from_git(ref, repo_root):
    """Load full merged bids payload from a git ref (supports split or legacy)."""
    idx_payload = _read_json_from_git(ref, BIDS_INDEX_REL.as_posix(), repo_root)
    if isinstance(idx_payload, dict):
        detail_map = {}
        cities = idx_payload.get("cities") or []
        city_ids = [c["cityId"] for c in cities if isinstance(c, dict) and c.get("cityId")]
        if not city_ids:
            city_ids = sorted({
                it.get("cityId")
                for it in (idx_payload.get("items") or [])
                if isinstance(it, dict) and it.get("cityId")
            })
        for cid in city_ids:
            det = _read_json_from_git(ref, f"data/bids/{cid}.json", repo_root)
            if isinstance(det, dict):
                detail_map[cid] = det
        return _merge_split_bids(idx_payload, detail_map)
    return _read_json_from_git(ref, BIDS_LEGACY_REL.as_posix(), repo_root)
