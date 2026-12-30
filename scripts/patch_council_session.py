#!/usr/bin/env python3
"""Partial differential updater for public council data (municipality x session).

The public files ``data/council/<cityId>.json`` are the canonical source of
truth in this repository. This CLI updates a single ``(cityId, sessionKey)``
cell without overwriting other municipalities, other sessions, unmentioned
records, or previously hand-edited fields omitted from the patch.

All changes are prepared inside a ``StagingBatch``, validated across every
city file (duplicate IDs, allowlist, URLs, status, progressBucket, pascoFields,
withdrawn normalization, counts, index/detail parity), and atomically swapped
into place only when every check passes.

Usage:
    # Patch one municipality x session cell
    python3 scripts/patch_council_session.py \\
      --city sayama --session 2026-09 --input patch.json

    # Dry-run validation without modifying any file
    python3 scripts/patch_council_session.py \\
      --city sayama --session 2026-09 --input patch.json --dry-run

    # Rebuild index.json and manifest.json from public city files only
    python3 scripts/patch_council_session.py --rebuild-index-only
"""
import argparse
import collections
import datetime
import json
import pathlib
import re
import sys
import unicodedata
from urllib.parse import urlparse

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from app_meta import classify_url_specificity  # noqa: E402
from atomic_io import StagingBatch  # noqa: E402
from build_council_data import (  # noqa: E402
    COUNCIL_DETAIL_SCHEMA_VERSION,
    DETAIL_FIELDS,
    INDEX_FIELDS,
    PUBLIC_FIELDS,
    SESSION_KEY_RE,
    STATUSES,
    VALID_PASCO_FIELDS,
    build_delta_city_payload,
    counts,
    is_delta_city_payload,
    load_merged_council_by_city,
    make_council_id,
    merge_council_item,
    normalize_council_item,
    rebuild_index_from_public,
    sort_council_items,
)
from sync_manifest import build_manifest  # noqa: E402

STATUS_RANK = {"unknown": 0, "provisional": 1, "confirmed": 2}
DERIVED_FIELDS = {"sessionKey", "progressBucket", "closed"}
ALLOWED_PATCH_FIELDS = set(PUBLIC_FIELDS) - DERIVED_FIELDS
THEME_NORM_RE = re.compile(r"[\s\u3000・、。，．,./／\-―－‐（）()「」『』【】\[\]<>＜＞:：;；]+")


def _normalize_theme_key(theme):
    norm = unicodedata.normalize("NFKC", str(theme or "")).lower()
    return THEME_NORM_RE.sub("", norm)


def _merge_council_sources(prev_sources, incoming_sources):
    """Union-merge council sources[] keyed by normalized URL, preserving existing entries."""
    merged = []
    index_by_url = {}
    for src_list in (prev_sources or [], incoming_sources or []):
        if not isinstance(src_list, list):
            continue
        for src in src_list:
            if not isinstance(src, dict):
                continue
            url = str(src.get("url") or "").strip()
            key = url.lower() if url else json.dumps(src, ensure_ascii=False, sort_keys=True)
            if key in index_by_url:
                existing = merged[index_by_url[key]]
                for sk, sv in src.items():
                    if sv is not None and sv != "":
                        existing[sk] = sv
            else:
                index_by_url[key] = len(merged)
                merged.append(dict(src))
    return merged


def _is_valid_http_url(url):
    if not isinstance(url, str):
        return False
    trimmed = url.strip()
    if not trimmed or trimmed != url or any(ch.isspace() for ch in trimmed):
        return False
    try:
        parsed = urlparse(trimmed)
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and bool(parsed.netloc) and "." in parsed.netloc


def _validate_iso_date(val, label):
    if not isinstance(val, str):
        raise ValueError(f"invalid ISO date for {label}: {val!r}")
    try:
        return datetime.date.fromisoformat(val).isoformat()
    except ValueError as exc:
        raise ValueError(f"invalid ISO date for {label}: {val!r}") from exc


def _load_city_entries(root):
    index_path = pathlib.Path(root) / "data" / "council" / "index.json"
    idx = json.loads(index_path.read_text(encoding="utf-8"))
    return idx.get("cities") or []


def _semantic_payload(item):
    """Compare all public fields except retrievedAt and omitted defaults."""
    out = {}
    for k, v in item.items():
        if k == "retrievedAt":
            continue
        if k == "closed" and v is None:
            continue
        if k == "category" and v in (None, "", "general-question"):
            continue
        out[k] = v
    return out


def _validate_staged_council(root, city_entries, updated_city_payloads, staged_index):
    """Validate full cross-city council integrity before committing (supports delta and legacy full)."""
    root = pathlib.Path(root)
    city_ids = [c["cityId"] for c in city_entries]
    idx_items = staged_index.get("items") or []
    idx_by_id = {}
    for it in idx_items:
        iid = it.get("id")
        if not isinstance(iid, str) or not iid.strip():
            raise ValueError(f"staged index: missing or invalid id {iid!r}")
        if iid in idx_by_id:
            raise ValueError(f"duplicate council id in staged index: {iid!r}")
        extra = set(it) - set(INDEX_FIELDS)
        if extra:
            raise ValueError(f"staged index {iid}: non-allowlisted fields {sorted(extra)}")
        idx_by_id[iid] = it

    detail_by_id = {}
    all_items = []
    for cid in city_ids:
        payload = updated_city_payloads.get(cid)
        if payload is None:
            payload = json.loads((root / "data" / "council" / f"{cid}.json").read_text(encoding="utf-8"))
        if payload.get("cityId") != cid:
            raise ValueError(f"council/{cid}: cityId mismatch {payload.get('cityId')!r}")
        is_delta = is_delta_city_payload(payload)
        if is_delta and payload.get("schemaVersion") != COUNCIL_DETAIL_SCHEMA_VERSION:
            raise ValueError(
                f"council/{cid}: expected schemaVersion={COUNCIL_DETAIL_SCHEMA_VERSION}, got {payload.get('schemaVersion')!r}"
            )
        items = payload.get("items") or []
        p_counts = payload.get("counts") or {}
        if p_counts.get("total") != len(items):
            raise ValueError(f"council/{cid}: counts.total mismatch")
        for raw_it in items:
            iid = raw_it.get("id")
            if not isinstance(iid, str) or not iid.strip():
                raise ValueError(f"council/{cid}: missing or invalid id {iid!r}")
            if iid in detail_by_id:
                raise ValueError(f"duplicate council id across cities: {iid!r}")
            if is_delta:
                extra = set(raw_it) - set(DETAIL_FIELDS)
                if extra:
                    raise ValueError(f"council/{cid} {iid}: non-delta fields {sorted(extra)}")
                idx_it = idx_by_id.get(iid)
                if idx_it is None:
                    raise ValueError(f"council/{cid} {iid}: missing from staged index")
                it = merge_council_item(idx_it, raw_it)
            else:
                extra = set(raw_it) - set(PUBLIC_FIELDS)
                if extra:
                    raise ValueError(f"council/{cid} {iid}: non-allowlisted fields {sorted(extra)}")
                it = raw_it
            if it.get("cityId") != cid:
                raise ValueError(f"council/{cid} {iid}: item cityId mismatch {it.get('cityId')!r}")
            if it.get("status") not in STATUSES:
                raise ValueError(f"council/{cid} {iid}: bad status {it.get('status')!r}")
            sk = it.get("sessionKey")
            if not isinstance(sk, str) or not SESSION_KEY_RE.match(sk):
                raise ValueError(f"council/{cid} {iid}: invalid sessionKey {sk!r}")
            if not _is_valid_http_url(it.get("officialUrl")):
                raise ValueError(f"council/{cid} {iid}: invalid officialUrl {it.get('officialUrl')!r}")
            pfields = it.get("pascoFields")
            if pfields is not None:
                if not isinstance(pfields, list) or any(pf not in VALID_PASCO_FIELDS for pf in pfields):
                    raise ValueError(f"council/{cid} {iid}: invalid pascoFields {pfields!r}")
            if it.get("closed") == "withdrawn":
                if it.get("progress") != "未確認" or it.get("progressBucket") != "未確認":
                    raise ValueError(f"council/{cid} {iid}: withdrawn item must have progress='未確認'")
            # A-09: confirmed quality gate
            if it.get("status") == "confirmed":
                ans_sum = str(it.get("answerSummary") or "").strip()
                if not ans_sum or ans_sum == "未確認":
                    raise ValueError(
                        f"council/{cid} {iid}: confirmed item requires substantive answerSummary (got {ans_sum!r})"
                    )
                url_str = str(it.get("officialUrl") or "")
                if "g07_shitsumon.asp" in url_str.lower():
                    raise ValueError(
                        f"council/{cid} {iid}: confirmed item must not use question-list URL {url_str!r}"
                    )
            detail_by_id[iid] = it
            all_items.append(it)

    if set(idx_by_id) != set(detail_by_id):
        raise ValueError("staged index/detail id set mismatch")
    for iid in detail_by_id:
        for fk in INDEX_FIELDS:
            if idx_by_id[iid].get(fk) != detail_by_id[iid].get(fk):
                raise ValueError(f"staged index/detail drift {iid}.{fk}")
    if staged_index["counts"]["total"] != len(all_items):
        raise ValueError("staged index counts.total mismatch")


def _load_patch_payload(input_path):
    raw = json.loads(pathlib.Path(input_path).read_text(encoding="utf-8"))
    if isinstance(raw, list):
        return {"items": raw}
    if isinstance(raw, dict) and isinstance(raw.get("items"), list):
        return raw
    raise ValueError("patch input must be a JSON list of items or an object with 'items' list")


def patch_council_session(
    root=ROOT,
    city_id=None,
    session_key=None,
    patch_data=None,
    updated_at=None,
    retrieved_at=None,
    allow_status_downgrade=False,
    require_id=False,
    rebuild_index_only=False,
    dry_run=False,
):
    """Apply a partial session patch (or rebuild index only) with staging + atomic commit."""
    root = pathlib.Path(root)
    city_entries = _load_city_entries(root)
    city_tuples = [(c["cityId"], c["name"]) for c in city_entries]
    valid_city_ids = {cid for cid, _ in city_tuples}

    if rebuild_index_only:
        index_path = root / "data" / "council" / "index.json"
        old_index_text = index_path.read_text(encoding="utf-8") if index_path.exists() else None
        staged_index, summary = rebuild_index_from_public(root=root, updated_at=updated_at)
        new_index_text = json.dumps(staged_index, ensure_ascii=False, indent=1) + "\n"
        size_overrides = {"data/council/index.json": len(new_index_text.encode("utf-8"))}
        staged_manifest = build_manifest(
            root=root,
            council_index=staged_index,
            file_size_overrides=size_overrides,
        )
        new_manifest_text = json.dumps(staged_manifest, ensure_ascii=False, indent=1) + "\n"
        old_manifest_path = root / "data" / "manifest.json"
        old_manifest_text = old_manifest_path.read_text(encoding="utf-8") if old_manifest_path.exists() else None

        changed_files = []
        if new_index_text != old_index_text:
            changed_files.append("data/council/index.json")
        if new_manifest_text != old_manifest_text:
            changed_files.append("data/manifest.json")

        with StagingBatch(root) as batch:
            if new_index_text != old_index_text:
                batch.stage_text("data/council/index.json", new_index_text)
            if new_manifest_text != old_manifest_text:
                batch.stage_text("data/manifest.json", new_manifest_text)
            if not dry_run and batch.staged_files():
                batch.commit(
                    validate_fn=lambda _: _validate_staged_council(root, city_entries, {}, staged_index)
                )
            else:
                _validate_staged_council(root, city_entries, {}, staged_index)

        return {
            "mode": "rebuild_index_only",
            "dryRun": dry_run,
            "changed": bool(changed_files),
            "writtenFiles": [] if dry_run else changed_files,
            "stagedFiles": changed_files,
            "counts": summary,
            "manifestGeneratedAt": staged_manifest["generatedAt"],
        }

    # Partial cell patch mode
    if city_id not in valid_city_ids:
        raise ValueError(f"unknown cityId: {city_id!r}")
    if not isinstance(session_key, str) or not SESSION_KEY_RE.match(session_key):
        raise ValueError(f"invalid sessionKey: {session_key!r} (expected YYYY-MM)")
    if not isinstance(patch_data, dict) or not isinstance(patch_data.get("items"), list):
        raise ValueError("patch_data must contain an 'items' list")

    patch_default_session = patch_data.get("session")
    patch_retrieved_at = retrieved_at or patch_data.get("retrievedAt")
    requested_updated_at = _validate_iso_date(updated_at, "updatedAt") if updated_at else (
        _validate_iso_date(patch_data["updatedAt"], "patch.updatedAt")
        if patch_data.get("updatedAt") else None
    )

    # Load all existing city records (merged index + delta or legacy full) to guard against collisions.
    _, _, merged_by_city = load_merged_council_by_city(root, city_entries=city_entries)
    other_id_locations = {}
    target_payload = None
    for cid, _ in city_tuples:
        payload = merged_by_city[cid]
        if cid == city_id:
            target_payload = payload
        for it in payload.get("items") or []:
            iid = it.get("id")
            if cid != city_id or it.get("sessionKey") != session_key:
                other_id_locations[iid] = (cid, it.get("sessionKey"))

    existing_items = list(target_payload.get("items") or [])
    by_id = {it["id"]: dict(it) for it in existing_items}
    target_cell_ids = {it["id"] for it in existing_items if it.get("sessionKey") == session_key}

    added_ids = []
    updated_ids = []
    unchanged_ids = []
    seen_patch_ids = set()

    for idx, raw_item in enumerate(patch_data["items"]):
        if not isinstance(raw_item, dict):
            raise ValueError(f"patch.items[{idx}]: must be an object")

        patch_cid = raw_item.get("cityId")
        if patch_cid is not None and patch_cid != city_id:
            raise ValueError(f"patch.items[{idx}]: cityId {patch_cid!r} != --city {city_id!r}")
        patch_sk = raw_item.get("sessionKey")
        if patch_sk is not None and patch_sk != session_key:
            raise ValueError(f"patch.items[{idx}]: sessionKey {patch_sk!r} != --session {session_key!r}")

        # Keep only allowlisted public fields (silently drop internal keys like inferences/contentHash)
        filtered = {k: v for k, v in raw_item.items() if k in ALLOWED_PATCH_FIELDS}
        filtered["cityId"] = city_id
        if "session" not in filtered and patch_default_session:
            filtered["session"] = patch_default_session

        explicit_id = filtered.get("id")
        if explicit_id:
            if not isinstance(explicit_id, str) or not explicit_id.strip():
                raise ValueError(f"patch.items[{idx}]: invalid id {explicit_id!r}")
            if explicit_id in other_id_locations:
                loc = other_id_locations[explicit_id]
                raise ValueError(
                    f"patch.items[{idx}]: id {explicit_id!r} belongs to {loc[0]}/{loc[1]}, cannot patch under {city_id}/{session_key}"
                )
            item_id = explicit_id
        else:
            if require_id:
                raise ValueError(
                    f"patch.items[{idx}]: --require-id is set, explicit 'id' is required for every patch item"
                )
            session_label = filtered.get("session")
            if not session_label:
                raise ValueError(f"patch.items[{idx}]: new item without id requires 'session'")
            theme = filtered.get("theme") or ""
            norm_theme = _normalize_theme_key(theme)
            meeting_date = filtered.get("meetingDate")
            inc_member = str(filtered.get("member") or "").strip()
            inc_status = filtered.get("status")
            # A-09: prevent accidental duplicate creation when undated item or same-theme provisional exists
            if norm_theme:
                for exist_id in sorted(target_cell_ids):
                    ex_it = by_id.get(exist_id)
                    if not ex_it:
                        continue
                    ex_norm_theme = _normalize_theme_key(ex_it.get("theme"))
                    if not ex_norm_theme:
                        continue
                    is_undated = "_undated_" in exist_id
                    same_member = bool(inc_member and inc_member == str(ex_it.get("member") or "").strip())
                    theme_match = ex_norm_theme == norm_theme
                    theme_overlap = (
                        same_member
                        and min(len(ex_norm_theme), len(norm_theme)) >= 6
                        and (ex_norm_theme in norm_theme or norm_theme in ex_norm_theme)
                    )
                    is_exact_same_undated = (
                        is_undated
                        and ex_it.get("session") == session_label
                        and ex_it.get("meetingDate") == meeting_date
                        and (ex_it.get("theme") or "").strip() == theme.strip()
                    )
                    if is_undated and not is_exact_same_undated and (theme_match or theme_overlap):
                        raise ValueError(
                            f"patch.items[{idx}]: potential duplicate of undated item {exist_id!r} "
                            f"in {city_id}/{session_key}; specify explicit 'id' to update in-place"
                        )
                    if (
                        theme_match
                        and ex_it.get("status") in ("provisional", "unknown")
                        and (ex_it.get("meetingDate") != meeting_date or inc_status == "confirmed")
                    ):
                        raise ValueError(
                            f"patch.items[{idx}]: potential duplicate of existing item {exist_id!r} "
                            f"in {city_id}/{session_key}; specify explicit 'id' to update in-place"
                        )
            seq = 0
            while True:
                cand_id = make_council_id(city_id, session_label, meeting_date, theme, seq=seq)
                if cand_id in other_id_locations:
                    seq += 1
                    continue
                if cand_id in by_id and cand_id in target_cell_ids:
                    existing_cand = by_id[cand_id]
                    if (
                        existing_cand.get("session") == session_label
                        and existing_cand.get("meetingDate") == meeting_date
                        and (existing_cand.get("theme") or "").strip() == theme.strip()
                    ):
                        item_id = cand_id
                        break
                    seq += 1
                    continue
                item_id = cand_id
                break

        if item_id in seen_patch_ids:
            raise ValueError(f"duplicate id in patch: {item_id!r}")
        seen_patch_ids.add(item_id)

        if item_id in by_id:
            prev = by_id[item_id]
            # Field-level merge: preserve hand-edited fields omitted by the patch.
            merged_raw = dict(prev)
            for k, v in filtered.items():
                if k in ("id", "sources"):
                    continue
                merged_raw[k] = v
            merged_raw["id"] = item_id
            merged_raw["cityId"] = city_id
            merged_raw["sessionKey"] = session_key

            # A-09: union-merge sources[] and auto-archive old officialUrl when replaced
            prev_url = str(prev.get("officialUrl") or "").strip()
            next_url = str(merged_raw.get("officialUrl") or "").strip()
            has_sources_update = "sources" in filtered
            url_changed = bool(prev_url and next_url and prev_url != next_url)
            if has_sources_update or url_changed:
                combined_sources = _merge_council_sources(
                    prev.get("sources"),
                    filtered.get("sources") if has_sources_update else None,
                )
                if url_changed and not any(
                    str(s.get("url") or "").strip().lower() == prev_url.lower()
                    for s in combined_sources
                ):
                    archive_kind = (
                        "question_notice"
                        if (prev.get("status") in ("provisional", "unknown") or "shitsumon" in prev_url.lower())
                        else "list"
                    )
                    combined_sources.append({
                        "kind": archive_kind,
                        "label": prev.get("sourceTitle") or ("質問通告等（旧出典）" if archive_kind == "question_notice" else "旧出典"),
                        "url": prev_url,
                        "specificity": classify_url_specificity(prev_url, "council", item=prev),
                    })
                merged_raw["sources"] = combined_sources

            # Guard against accidental status downgrade
            prev_status = prev.get("status")
            next_status = merged_raw.get("status")
            if (
                not allow_status_downgrade
                and prev_status in STATUS_RANK
                and next_status in STATUS_RANK
                and STATUS_RANK[next_status] < STATUS_RANK[prev_status]
            ):
                raise ValueError(
                    f"status downgrade blocked for {item_id}: {prev_status!r} -> {next_status!r} "
                    "(use --allow-status-downgrade if intentional)"
                )

            normalized = normalize_council_item(
                merged_raw,
                session_key=session_key,
                preserve_absent_optional=True,
            )
            if _semantic_payload(normalized) == _semantic_payload(prev):
                # Purely idempotent: preserve exact existing record including retrievedAt.
                unchanged_ids.append(item_id)
                continue
            if "retrievedAt" not in filtered and patch_retrieved_at:
                normalized["retrievedAt"] = patch_retrieved_at
            by_id[item_id] = normalized
            updated_ids.append(item_id)
        else:
            new_raw = dict(filtered)
            new_raw["id"] = item_id
            new_raw["cityId"] = city_id
            new_raw["sessionKey"] = session_key
            new_raw.setdefault("category", "general-question")
            new_raw.setdefault("meetingDate", None)
            new_raw.setdefault("answererRole", "未確認")
            new_raw.setdefault("stance", "未確認")
            new_raw.setdefault("progress", "未確認")
            new_raw.setdefault("facts", [])
            new_raw.setdefault("unknowns", [])
            new_raw.setdefault("pascoFields", [])
            if not new_raw.get("retrievedAt") and patch_retrieved_at:
                new_raw["retrievedAt"] = patch_retrieved_at
            if not new_raw.get("session"):
                raise ValueError(f"patch.items[{idx}]: new item {item_id!r} requires 'session'")
            normalized = normalize_council_item(
                new_raw,
                session_key=session_key,
                preserve_absent_optional=True,
            )
            by_id[item_id] = normalized
            added_ids.append(item_id)

    has_item_changes = bool(added_ids or updated_ids)
    new_city_items = sort_council_items(list(by_id.values()))
    new_city_updated = (
        requested_updated_at
        if (requested_updated_at and (has_item_changes or updated_at))
        else target_payload.get("updatedAt")
    )
    new_city_counts = counts(new_city_items, cities=city_tuples)
    new_city_full_payload = {
        "cityId": city_id,
        "name": target_payload["name"],
        "updatedAt": new_city_updated,
        "counts": new_city_counts,
        "items": new_city_items,
    }
    new_city_payload = build_delta_city_payload(
        city_id,
        target_payload["name"],
        new_city_updated,
        new_city_counts,
        new_city_items,
    )

    city_rel = f"data/council/{city_id}.json"
    city_path = root / city_rel
    old_city_text = city_path.read_text(encoding="utf-8")
    new_city_text = json.dumps(new_city_payload, ensure_ascii=False, indent=1) + "\n"

    index_overrides = {city_id: new_city_full_payload} if (has_item_changes or new_city_text != old_city_text) else {}
    validate_overrides = {city_id: new_city_payload} if new_city_text != old_city_text else {}
    staged_index, summary = rebuild_index_from_public(
        root=root,
        city_payload_overrides=index_overrides,
    )
    new_index_text = json.dumps(staged_index, ensure_ascii=False, indent=1) + "\n"
    size_overrides = {
        city_rel: len(new_city_text.encode("utf-8")),
        "data/council/index.json": len(new_index_text.encode("utf-8")),
    }
    staged_manifest = build_manifest(
        root=root,
        council_index=staged_index,
        file_size_overrides=size_overrides,
    )

    index_path = root / "data" / "council" / "index.json"
    manifest_path = root / "data" / "manifest.json"
    old_index_text = index_path.read_text(encoding="utf-8") if index_path.exists() else None
    old_manifest_text = manifest_path.read_text(encoding="utf-8") if manifest_path.exists() else None
    new_manifest_text = json.dumps(staged_manifest, ensure_ascii=False, indent=1) + "\n"

    staged_files = []
    if new_city_text != old_city_text:
        staged_files.append(city_rel)
    if new_index_text != old_index_text:
        staged_files.append("data/council/index.json")
    if new_manifest_text != old_manifest_text:
        staged_files.append("data/manifest.json")

    with StagingBatch(root) as batch:
        if city_rel in staged_files:
            batch.stage_text(city_rel, new_city_text)
        if "data/council/index.json" in staged_files:
            batch.stage_text("data/council/index.json", new_index_text)
        if "data/manifest.json" in staged_files:
            batch.stage_text("data/manifest.json", new_manifest_text)
        if not dry_run and staged_files:
            batch.commit(
                validate_fn=lambda _: _validate_staged_council(root, city_entries, validate_overrides, staged_index)
            )
        else:
            _validate_staged_council(root, city_entries, validate_overrides, staged_index)

    return {
        "mode": "patch_session",
        "cityId": city_id,
        "sessionKey": session_key,
        "dryRun": dry_run,
        "changed": bool(staged_files),
        "added": len(added_ids),
        "updated": len(updated_ids),
        "unchanged": len(unchanged_ids),
        "addedIds": added_ids,
        "updatedIds": updated_ids,
        "stagedFiles": staged_files,
        "writtenFiles": [] if dry_run else staged_files,
        "counts": summary,
        "manifestGeneratedAt": staged_manifest["generatedAt"],
    }


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Partially patch one municipality x session in data/council/.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--city", help="Target cityId")
    parser.add_argument("--session", help="Target sessionKey (YYYY-MM)")
    parser.add_argument("--input", help="Patch JSON file path")
    parser.add_argument("--updated-at", help="Override updatedAt ISO date (YYYY-MM-DD)")
    parser.add_argument("--retrieved-at", help="Default retrievedAt ISO timestamp for added/updated items")
    parser.add_argument("--allow-status-downgrade", action="store_true",
                        help="Allow downgrading confirmed/provisional status")
    parser.add_argument("--require-id", action="store_true",
                        help="Require explicit 'id' on every patch item (prevents undated/theme duplicate creation)")
    parser.add_argument("--rebuild-index-only", action="store_true",
                        help="Rebuild index.json and manifest.json from public city files only")
    parser.add_argument("--dry-run", action="store_true", help="Stage and validate without writing files")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if args.rebuild_index_only:
            res = patch_council_session(
                root=pathlib.Path(args.root),
                updated_at=args.updated_at,
                rebuild_index_only=True,
                dry_run=args.dry_run,
            )
        else:
            if not args.city or not args.session or not args.input:
                print("--city, --session, and --input are required unless --rebuild-index-only is set", file=sys.stderr)
                return 2
            patch_data = _load_patch_payload(args.input)
            res = patch_council_session(
                root=pathlib.Path(args.root),
                city_id=args.city,
                session_key=args.session,
                patch_data=patch_data,
                updated_at=args.updated_at,
                retrieved_at=args.retrieved_at,
                allow_status_downgrade=args.allow_status_downgrade,
                require_id=args.require_id,
                dry_run=args.dry_run,
            )
    except (ValueError, json.JSONDecodeError, FileNotFoundError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.format == "json":
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        if res["mode"] == "rebuild_index_only":
            tag = "DRY-RUN" if res["dryRun"] else ("UPDATED" if res["changed"] else "OK (unchanged)")
            print(
                f"{tag} rebuild-index-only total={res['counts']['total']} "
                f"generatedAt={res['manifestGeneratedAt']} files={res['stagedFiles']}"
            )
        else:
            tag = "DRY-RUN" if res["dryRun"] else ("UPDATED" if res["changed"] else "OK (unchanged)")
            print(
                f"{tag} {res['cityId']}/{res['sessionKey']} "
                f"added={res['added']} updated={res['updated']} unchanged={res['unchanged']} "
                f"total={res['counts']['total']} files={res['stagedFiles']}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
