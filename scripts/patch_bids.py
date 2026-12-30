#!/usr/bin/env python3
"""Differential updater and cross-channel merger for public bids data.

Supports both the canonical split format (``data/bids/index.json`` +
``data/bids/<cityId>.json``) and legacy monolithic ``data/bids.json``.

Features:
  - ``--dry-run`` validation without modifying any file
  - Strict idempotency (re-applying the same patch yields zero file changes)
  - ``VERIFIED`` / ``VERIFIED_CORRECTED`` downgrade guard (override with
    ``--allow-status-downgrade``)
  - Existing non-empty ``participants`` protection against accidental wipe
  - Cross-channel deduplication & promotion merge between channel ① (Saitama
    e-bid portal) and channel ② (municipality HP result PDF/page): matches by
    ``(cityId, openDate, amount, normalized_winner)`` or
    ``(cityId, openDate, normalized_title)``, preserving the existing ①-channel
    ``controlNo`` / ``recordKey`` while promoting direct PDF URL,
    ``directLinkStatus``, ``sources[]``, ``verificationStatus``, and
    ``contractStatus``.
  - Atomic multi-file update via ``StagingBatch`` + automatic
    ``data/manifest.json`` synchronization.

Usage:
    python3 scripts/patch_bids.py --input patch.json [--dry-run] [--format text|json]
    python3 scripts/patch_bids.py --rebuild-index-only [--dry-run]
"""
import argparse
import datetime
import json
import pathlib
import re
import sys
import unicodedata
from urllib.parse import urlparse

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from app_meta import (  # noqa: E402
    CITIES,
    CITY_NAMES,
    FORBIDDEN_BID_URL_TOKENS,
    FORBIDDEN_LEGACY_NOTE_TOKENS,
    VALID_BID_AMOUNT_BASES,
    VALID_BID_CATEGORIES,
    VALID_BID_CHANNELS,
    VALID_BID_CONTRACT_STATUSES,
    VALID_BID_DIRECT_LINK_STATUSES,
    VALID_BID_EXCEPTION_STATUSES,
    VALID_BID_VERIFICATION_STATUSES,
    VALID_CITY_IDS,
)
from atomic_io import StagingBatch  # noqa: E402
from bids_loader import (  # noqa: E402
    BIDS_INDEX_REL,
    BIDS_LEGACY_REL,
    build_bids_index_payload,
    build_delta_bid_city_payload,
    has_split_bids,
    load_bids_merged,
    split_bids_payload,
)
from sync_manifest import build_manifest  # noqa: E402

ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

VERIFICATION_RANK = {
    "NOT_FOUND_DELETE_RECOMMENDED": 0,
    "SIMILAR_ONLY_HOLD": 0,
    "UNVERIFIED": 1,
    "VERIFIED": 2,
    "VERIFIED_CORRECTED": 3,
}

DIRECT_LINK_RANK = {
    "portal_only": 0,
    "list_page_verified": 1,
    "direct_page_verified": 2,
    "direct_pdf_verified": 3,
}

CONTRACT_STATUS_RANK = {
    "UNKNOWN": 0,
    "CONTRACT_AMOUNT_RECORDED": 1,
    "CONTRACTED": 2,
    "COMPLETED": 3,
}

CORP_DESIGNATOR_RE = re.compile(
    r"(株式会社|\(株\)|（株）|有限会社|\(有\)|（有）|合同会社|合資会社|合名会社|一般社団法人|公益社団法人|一般財団法人|公益財団法人)"
)
BRANCH_SUFFIX_RE = re.compile(
    r"(北関東支店|関東支店|埼玉支店|東京支店|さいたま支店|本店|本社|支店|営業所|事務所|出張所)$"
)
TITLE_NOISE_RE = re.compile(r"[\s\u3000・、。，．,./／\-―－‐（）()「」『』【】\[\]<>＜＞:：;；]+")
WINNER_NOISE_RE = re.compile(r"[\s\u3000・、。，．,./／\-―－‐（）()「」『』【】]+")
EBID_CONTROL_NO_RE = re.compile(r"^\d{6}$|^\d{10,12}$")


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
    if not isinstance(val, str) or not ISO_DATE_RE.match(val.strip()):
        raise ValueError(f"invalid ISO date for {label}: {val!r}")
    try:
        return datetime.date.fromisoformat(val.strip()).isoformat()
    except ValueError as exc:
        raise ValueError(f"invalid ISO date for {label}: {val!r}") from exc


def normalize_bid_title(title):
    """Normalize a bid title for cross-channel matching (NFKC, lower, strip punctuation)."""
    norm = unicodedata.normalize("NFKC", str(title or "")).lower()
    return TITLE_NOISE_RE.sub("", norm)


def normalize_bid_winner(winner):
    """Normalize a winner company name for cross-channel matching."""
    norm = unicodedata.normalize("NFKC", str(winner or "")).strip().lower()
    norm = CORP_DESIGNATOR_RE.sub("", norm)
    norm = WINNER_NOISE_RE.sub("", norm)
    norm = BRANCH_SUFFIX_RE.sub("", norm)
    return norm


def _is_ebid_control_no(cno):
    return isinstance(cno, str) and bool(EBID_CONTROL_NO_RE.match(cno.strip()))


def _detect_channel(item, channel_hint="auto"):
    if channel_hint in ("ebid", "city_hp"):
        return channel_hint
    cno = str(item.get("controlNo") or "")
    dls = item.get("directLinkStatus") or ""
    url = str(item.get("officialUrl") or "")
    if cno.startswith("市HP-") or cno.startswith("契第"):
        return "city_hp"
    if dls in ("direct_pdf_verified", "direct_page_verified", "list_page_verified"):
        return "city_hp"
    if url and "pref.saitama.lg.jp" not in url and "ebid2.pref.saitama.lg.jp" not in url:
        return "city_hp"
    return "ebid"


def _merge_sources_union(existing_sources, incoming_sources):
    merged = []
    seen_urls = set()
    for src_list in (existing_sources or [], incoming_sources or []):
        if not isinstance(src_list, list):
            continue
        for src in src_list:
            if not isinstance(src, dict):
                continue
            u = str(src.get("url") or "").strip()
            key = u.lower() if u else json.dumps(src, ensure_ascii=False, sort_keys=True)
            if key in seen_urls:
                continue
            seen_urls.add(key)
            merged.append(dict(src))
    return merged


def _sort_bids_items(items):
    def _key(b):
        od = str(b.get("openDate") or "")
        has_od = 0 if ISO_DATE_RE.match(od) else 1
        inv_od = "".join(chr(ord("9") - ord(c)) if c.isdigit() else c for c in od) if not has_od else ""
        return (has_od, inv_od, str(b.get("cityId") or ""), str(b.get("recordKey") or b.get("controlNo") or ""))

    return sorted(items, key=_key)


def _canon_bid(item):
    return json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _validate_bids_items(items):
    seen_city_cat_cno = set()
    seen_rkey = set()
    for idx, b in enumerate(items):
        ctx = f"bids[{idx}]({b.get('recordKey') or b.get('controlNo')})"
        cno = b.get("controlNo")
        if not isinstance(cno, str) or not cno.strip() or cno != cno.strip():
            raise ValueError(f"{ctx}: invalid or missing controlNo {cno!r}")

        rkey = b.get("recordKey")
        if not isinstance(rkey, str) or not rkey.strip():
            raise ValueError(f"{ctx}: invalid or missing recordKey {rkey!r}")
        if rkey in seen_rkey:
            raise ValueError(f"{ctx}: duplicate recordKey {rkey!r}")
        seen_rkey.add(rkey)

        cid = b.get("cityId")
        if cid not in VALID_CITY_IDS:
            raise ValueError(f"{ctx}: invalid cityId {cid!r}")

        cat = b.get("category")
        if cat not in VALID_BID_CATEGORIES:
            raise ValueError(f"{ctx}: invalid category {cat!r}")

        # A-14: controlNo uniqueness is scoped to (cityId, category, controlNo); recordKey is globally unique
        scoped_key = (cid, cat, cno)
        if scoped_key in seen_city_cat_cno:
            raise ValueError(f"{ctx}: duplicate controlNo {cno!r} in ({cid}, {cat})")
        seen_city_cat_cno.add(scoped_key)

        _validate_iso_date(b.get("openDate"), f"{ctx}.openDate")
        if b.get("amountBasis") not in VALID_BID_AMOUNT_BASES:
            raise ValueError(f"{ctx}: invalid amountBasis {b.get('amountBasis')!r}")
        amt = b.get("amount")
        if amt is None:
            if b.get("amountBasis") != "unknown":
                raise ValueError(f"{ctx}: amount is null but amountBasis={b.get('amountBasis')!r}")
        elif isinstance(amt, bool) or not isinstance(amt, (int, float)) or amt < 0:
            raise ValueError(f"{ctx}: invalid amount {amt!r}")
        # A-08: amountBasis <-> priceBasis contradiction check
        pb_text = str(b.get("priceBasis") or "")
        a_basis = b.get("amountBasis")
        if a_basis == "total":
            for bad_tok in ("総額ではない", "単価契約", "月額", "単価/月額混在注意"):
                if bad_tok in pb_text:
                    raise ValueError(
                        f"{ctx}: amountBasis='total' contradicts priceBasis containing {bad_tok!r} ({pb_text!r})"
                    )
        elif a_basis == "monthly" and "単価契約" in pb_text and "月額" not in pb_text:
            raise ValueError(f"{ctx}: amountBasis='monthly' contradicts priceBasis {pb_text!r}")
        elif a_basis == "unit" and "月額" in pb_text and "単価" not in pb_text:
            raise ValueError(f"{ctx}: amountBasis='unit' contradicts priceBasis {pb_text!r}")
        # A-08: winnerCorpNo empty-string prohibition
        if "winnerCorpNo" in b and b["winnerCorpNo"] is not None:
            wc = b["winnerCorpNo"]
            if not isinstance(wc, str) or not wc.strip() or wc != wc.strip():
                raise ValueError(f"{ctx}: winnerCorpNo must be null or non-empty trimmed string, got {wc!r}")
        # A-08: participants structure check
        pts = b.get("participants")
        if pts is not None:
            if not isinstance(pts, list):
                raise ValueError(f"{ctx}: participants must be a list")
            winner_cnt = 0
            has_is_winner = False
            for p_idx, pt in enumerate(pts):
                if not isinstance(pt, dict) or not isinstance(pt.get("name"), str) or not pt["name"].strip():
                    raise ValueError(f"{ctx}.participants[{p_idx}]: invalid participant object")
                if "isWinner" in pt:
                    has_is_winner = True
                    if not isinstance(pt["isWinner"], bool):
                        raise ValueError(f"{ctx}.participants[{p_idx}]: isWinner must be boolean")
                    if pt["isWinner"] is True:
                        winner_cnt += 1
                pamt = pt.get("amount")
                if pamt is not None and (isinstance(pamt, bool) or not isinstance(pamt, (int, float)) or pamt < 0):
                    raise ValueError(f"{ctx}.participants[{p_idx}]: invalid amount {pamt!r}")
            if len(pts) > 0 and has_is_winner and winner_cnt != 1:
                raise ValueError(f"{ctx}: participants must contain exactly 1 isWinner=true entry, got {winner_cnt}")
        if "participantsIncomplete" in b and b["participantsIncomplete"] is not None:
            if not isinstance(b["participantsIncomplete"], bool):
                raise ValueError(f"{ctx}: participantsIncomplete must be boolean")
        if b.get("contractStatus") not in VALID_BID_CONTRACT_STATUSES:
            raise ValueError(f"{ctx}: invalid contractStatus {b.get('contractStatus')!r}")
        if b.get("directLinkStatus") not in VALID_BID_DIRECT_LINK_STATUSES:
            raise ValueError(f"{ctx}: invalid directLinkStatus {b.get('directLinkStatus')!r}")
        if b.get("verificationStatus") not in VALID_BID_VERIFICATION_STATUSES:
            raise ValueError(f"{ctx}: invalid verificationStatus {b.get('verificationStatus')!r}")

        url = b.get("officialUrl")
        if not _is_valid_http_url(url):
            raise ValueError(f"{ctx}: invalid officialUrl {url!r}")
        for tok in FORBIDDEN_BID_URL_TOKENS:
            if tok in url:
                raise ValueError(f"{ctx}: officialUrl contains forbidden action token {tok!r}")
        vn = str(b.get("verificationNote") or "")
        for tok in FORBIDDEN_LEGACY_NOTE_TOKENS:
            if tok in vn:
                raise ValueError(f"{ctx}: verificationNote contains forbidden legacy token {tok!r}")
        for s_idx, s in enumerate(b.get("sources") or []):
            if isinstance(s, dict) and s.get("url") and not _is_valid_http_url(s.get("url")):
                raise ValueError(f"{ctx}.sources[{s_idx}]: invalid URL {s.get('url')!r}")
        # A-06: sources[] direct link vs directLinkStatus='portal_only' consistency
        if b.get("directLinkStatus") == "portal_only":
            for s in b.get("sources") or []:
                if isinstance(s, dict) and s.get("specificity") == "direct" and _is_valid_http_url(s.get("url")):
                    raise ValueError(
                        f"{ctx}: sources[] has direct link {s.get('url')!r} but directLinkStatus is 'portal_only'"
                    )


def _find_cross_channel_match(incoming, existing_items):
    """Find an existing record matching ``incoming`` across channels ① and ②."""
    cid = incoming.get("cityId")
    od = incoming.get("openDate")
    if not cid or not od:
        return None
    inc_amt = incoming.get("amount")
    inc_win = normalize_bid_winner(incoming.get("winner"))
    inc_title = normalize_bid_title(incoming.get("title"))

    for ex in existing_items:
        if ex.get("cityId") != cid or ex.get("openDate") != od:
            continue
        # Rule 1: (cityId, openDate, amount, normalized_winner)
        ex_amt = ex.get("amount")
        ex_win = normalize_bid_winner(ex.get("winner"))
        if (
            inc_amt is not None
            and ex_amt is not None
            and inc_amt == ex_amt
            and inc_win
            and ex_win
            and (inc_win == ex_win or (min(len(inc_win), len(ex_win)) >= 4 and (inc_win in ex_win or ex_win in inc_win)))
        ):
            return ex
        # Rule 2: (cityId, openDate, normalized_title)
        ex_title = normalize_bid_title(ex.get("title"))
        if len(inc_title) >= 6 and inc_title == ex_title:
            return ex
    return None


def _merge_bid_records(
    prev,
    incoming,
    *,
    is_cross_channel=False,
    allow_status_downgrade=False,
    allow_overwrite_participants=False,
):
    """Merge ``incoming`` into ``prev`` respecting downgrade & participant guards."""
    prev_vs = prev.get("verificationStatus")
    inc_vs = incoming.get("verificationStatus")
    if (
        not allow_status_downgrade
        and prev_vs in VERIFICATION_RANK
        and inc_vs in VERIFICATION_RANK
        and VERIFICATION_RANK[prev_vs] >= 2
        and VERIFICATION_RANK[inc_vs] < VERIFICATION_RANK[prev_vs]
    ):
        raise ValueError(
            f"verificationStatus downgrade blocked for {prev.get('controlNo')}: "
            f"{prev_vs!r} -> {inc_vs!r} (use --allow-status-downgrade if intentional)"
        )

    merged = dict(prev)

    if is_cross_channel:
        # Preserve existing ①-channel identity (controlNo, recordKey, projectNo)
        # Promote direct link, sources[], verificationStatus, contractStatus, and fill missing fields.
        prev_dls_rank = DIRECT_LINK_RANK.get(prev.get("directLinkStatus"), 0)
        inc_dls_rank = DIRECT_LINK_RANK.get(incoming.get("directLinkStatus"), 0)

        prev_sources = list(prev.get("sources") or [])
        if prev.get("officialUrl") and not any(
            isinstance(s, dict) and s.get("url") == prev.get("officialUrl") for s in prev_sources
        ):
            prev_sources.append({
                "kind": "portal" if prev_dls_rank == 0 else "official",
                "specificity": "portal" if prev_dls_rank == 0 else "direct",
                "url": prev["officialUrl"],
                "label": "埼玉県電子入札総合案内" if prev_dls_rank == 0 else "公式出典",
            })
        inc_sources = list(incoming.get("sources") or [])
        if incoming.get("officialUrl") and not any(
            isinstance(s, dict) and s.get("url") == incoming.get("officialUrl") for s in inc_sources
        ):
            inc_spec = "direct" if inc_dls_rank >= 2 else ("list" if inc_dls_rank == 1 else "portal")
            inc_sources.append({
                "kind": "city_hp",
                "specificity": inc_spec,
                "url": incoming["officialUrl"],
                "label": incoming.get("directLinkLabel") or "自治体公式入札結果",
            })
        merged["sources"] = _merge_sources_union(prev_sources, inc_sources)

        if inc_dls_rank > prev_dls_rank and incoming.get("officialUrl"):
            merged["officialUrl"] = incoming["officialUrl"]
            merged["directLinkStatus"] = incoming["directLinkStatus"]
            if incoming.get("directLinkReason"):
                merged["directLinkReason"] = incoming["directLinkReason"]

        if (
            inc_vs in VERIFICATION_RANK
            and VERIFICATION_RANK[inc_vs] > VERIFICATION_RANK.get(prev_vs, -1)
        ):
            merged["verificationStatus"] = inc_vs
            if incoming.get("verificationNote"):
                merged["verificationNote"] = incoming["verificationNote"]
        elif incoming.get("verificationNote") and not prev.get("verificationNote"):
            merged["verificationNote"] = incoming["verificationNote"]

        inc_cs = incoming.get("contractStatus")
        if (
            inc_cs in CONTRACT_STATUS_RANK
            and CONTRACT_STATUS_RANK[inc_cs] > CONTRACT_STATUS_RANK.get(prev.get("contractStatus"), -1)
        ):
            merged["contractStatus"] = inc_cs

        # Upgrade participants only if incoming provides strictly richer data
        prev_pts = prev.get("participants") if isinstance(prev.get("participants"), list) else []
        inc_pts = incoming.get("participants") if isinstance(incoming.get("participants"), list) else []
        if inc_pts and (not prev_pts or (prev.get("participantsIncomplete") and len(inc_pts) > len(prev_pts))):
            merged["participants"] = inc_pts
            if "participantsIncomplete" in incoming:
                merged["participantsIncomplete"] = incoming["participantsIncomplete"]
            elif len(inc_pts) > len(prev_pts):
                merged.pop("participantsIncomplete", None)

        # Fill blank metadata fields without overwriting confirmed e-bid fields
        for opt_k in ("winnerCorpNo", "office", "priceBasis"):
            if not merged.get(opt_k) and incoming.get(opt_k):
                merged[opt_k] = incoming[opt_k]
        return merged

    # Same-key update: field-level merge with protections
    for k, v in incoming.items():
        if k == "sources":
            merged["sources"] = _merge_sources_union(prev.get("sources"), v)
        elif k == "participants":
            prev_pts = prev.get("participants") if isinstance(prev.get("participants"), list) else []
            if isinstance(v, list) and len(v) == 0 and len(prev_pts) > 0 and not allow_overwrite_participants:
                continue
            if (
                incoming.get("participantsIncomplete")
                and not prev.get("participantsIncomplete")
                and len(prev_pts) > len(v or [])
                and not allow_overwrite_participants
            ):
                continue
            merged["participants"] = v
        elif k == "verificationStatus":
            merged["verificationStatus"] = v
        elif k in ("recordKey", "controlNo"):
            merged[k] = prev.get(k) or v
        else:
            merged[k] = v
    return merged


def _validate_bids_exceptions_and_deleted(exceptions, deleted_records, final_items):
    active_rkeys = {b.get("recordKey") for b in final_items if isinstance(b, dict) and b.get("recordKey")}
    if not isinstance(exceptions, list):
        raise ValueError("bids.exceptions must be a list")
    for idx, ex in enumerate(exceptions):
        ctx = f"bids.exceptions[{idx}]"
        if not isinstance(ex, dict):
            raise ValueError(f"{ctx}: must be an object")
        st = ex.get("status")
        if st == "DELETED":
            raise ValueError(f"{ctx}: status='DELETED' must be stored in bids.deletedRecords[], not bids.exceptions[]")
        if st not in VALID_BID_EXCEPTION_STATUSES:
            raise ValueError(f"{ctx}: invalid status {st!r} (expected one of {sorted(VALID_BID_EXCEPTION_STATUSES)})")
        if ex.get("cityId") not in VALID_CITY_IDS:
            raise ValueError(f"{ctx}: invalid cityId {ex.get('cityId')!r}")
        if ex.get("category") not in VALID_BID_CATEGORIES:
            raise ValueError(f"{ctx}: invalid category {ex.get('category')!r}")
        if not isinstance(ex.get("reason"), str) or not ex.get("reason").strip():
            raise ValueError(f"{ctx}: reason must be a non-empty string")
        ch = ex.get("channel")
        if ch not in VALID_BID_CHANNELS:
            raise ValueError(f"{ctx}: invalid channel {ch!r} (expected one of {sorted(VALID_BID_CHANNELS)})")
        _validate_iso_date(ex.get("checkedAt"), f"{ctx}.checkedAt")
        ps = _validate_iso_date(ex.get("periodStart"), f"{ctx}.periodStart")
        pe = _validate_iso_date(ex.get("periodEnd"), f"{ctx}.periodEnd")
        if ps > pe:
            raise ValueError(f"{ctx}: periodStart ({ps}) > periodEnd ({pe})")
        if ex.get("sourceUrl") and not _is_valid_http_url(ex.get("sourceUrl")):
            raise ValueError(f"{ctx}: invalid sourceUrl {ex.get('sourceUrl')!r}")

    if not isinstance(deleted_records, list):
        raise ValueError("bids.deletedRecords must be a list")
    seen_del_rkeys = set()
    for idx, dr in enumerate(deleted_records):
        ctx = f"bids.deletedRecords[{idx}]"
        if not isinstance(dr, dict):
            raise ValueError(f"{ctx}: must be an object")
        if dr.get("cityId") not in VALID_CITY_IDS:
            raise ValueError(f"{ctx}: invalid cityId {dr.get('cityId')!r}")
        if dr.get("category") not in VALID_BID_CATEGORIES:
            raise ValueError(f"{ctx}: invalid category {dr.get('category')!r}")
        rk = dr.get("recordKey")
        if not isinstance(rk, str) or not rk.strip():
            raise ValueError(f"{ctx}: invalid or missing recordKey {rk!r}")
        if rk in seen_del_rkeys:
            raise ValueError(f"{ctx}: duplicate recordKey {rk!r}")
        seen_del_rkeys.add(rk)
        if rk in active_rkeys:
            raise ValueError(f"{ctx}: deleted recordKey {rk!r} collides with active bids.items[]")
        if not isinstance(dr.get("title"), str) or not dr.get("title").strip():
            raise ValueError(f"{ctx}: title must be a non-empty string")
        _validate_iso_date(dr.get("deletedAt"), f"{ctx}.deletedAt")
        if not isinstance(dr.get("reason"), str) or not dr.get("reason").strip():
            raise ValueError(f"{ctx}: reason must be a non-empty string")
        if dr.get("status") is not None and dr.get("status") != "DELETED":
            raise ValueError(f"{ctx}: status must be 'DELETED', got {dr.get('status')!r}")


def _resolve_exception_matches(existing_exceptions, touched_items, channel_hint="auto"):
    """Remove UNKNOWN exceptions satisfied by newly added/updated items in the same city/category/channel."""
    if not existing_exceptions or not touched_items:
        return list(existing_exceptions or []), []
    remaining = []
    resolved = []
    for ex in existing_exceptions:
        if not isinstance(ex, dict) or ex.get("status") != "UNKNOWN":
            remaining.append(ex)
            continue
        ex_cid = ex.get("cityId")
        ex_cat = ex.get("category")
        ex_ch = ex.get("channel")
        ex_start = ex.get("periodStart") or ""
        matched_item = None
        for it in touched_items:
            if it.get("cityId") != ex_cid or it.get("category") != ex_cat:
                continue
            it_ch = _detect_channel(it, channel_hint)
            if ex_ch is not None and it_ch != ex_ch:
                continue
            it_od = it.get("openDate") or ""
            if it_od and (not ex_start or it_od >= ex_start):
                matched_item = it
                break
        if matched_item is not None:
            resolved.append({
                "cityId": ex_cid,
                "category": ex_cat,
                "channel": ex_ch,
                "periodStart": ex.get("periodStart"),
                "periodEnd": ex.get("periodEnd"),
                "resolvedByRecordKey": matched_item.get("recordKey"),
                "resolvedByOpenDate": matched_item.get("openDate"),
            })
        else:
            remaining.append(ex)
    return remaining, resolved


def _load_patch_payload(input_path):
    raw = json.loads(pathlib.Path(input_path).read_text(encoding="utf-8"))
    if isinstance(raw, list):
        return {"items": raw}
    if isinstance(raw, dict) and isinstance(raw.get("items"), list):
        return raw
    raise ValueError("patch input must be a JSON list of bid items or an object with 'items' list")


def _resolve_cities(root, existing_bids):
    raw_cities = (existing_bids or {}).get("cities")
    if isinstance(raw_cities, list) and raw_cities:
        return [(c["cityId"], c["name"]) for c in raw_cities if isinstance(c, dict) and c.get("cityId")]
    return list(CITIES)


def patch_bids(
    root=ROOT,
    patch_data=None,
    updated_at=None,
    reconciled_at=None,
    channel="auto",
    allow_status_downgrade=False,
    allow_overwrite_participants=False,
    rebuild_index_only=False,
    dry_run=False,
):
    """Apply a differential patch to bids data (split or legacy) with StagingBatch."""
    root = pathlib.Path(root)
    split_mode = has_split_bids(root)
    existing_bids = load_bids_merged(root)
    if not isinstance(existing_bids, dict):
        raise FileNotFoundError(f"bids data not found under {root}")

    cities = _resolve_cities(root, existing_bids)
    existing_items = list(existing_bids.get("items") or [])
    existing_exceptions = list(existing_bids.get("exceptions") or [])
    existing_deleted = list(existing_bids.get("deletedRecords") or [])

    requested_updated_at = _validate_iso_date(updated_at, "updatedAt") if updated_at else (
        _validate_iso_date(patch_data["updatedAt"], "patch.updatedAt")
        if isinstance(patch_data, dict) and patch_data.get("updatedAt") else None
    )
    requested_reconciled_at = _validate_iso_date(reconciled_at, "reconciledAt") if reconciled_at else (
        _validate_iso_date(patch_data["reconciledAt"], "patch.reconciledAt")
        if isinstance(patch_data, dict) and patch_data.get("reconciledAt") else None
    )

    added_keys = []
    updated_keys = []
    added_rkeys = []
    updated_rkeys = []
    cross_channel_merged = []
    unchanged_keys = []
    resolved_exceptions = []
    touched_items = []
    exceptions_changed = False
    deleted_changed = False

    if not rebuild_index_only:
        if not isinstance(patch_data, dict) or not isinstance(patch_data.get("items"), list):
            raise ValueError("patch_data must contain an 'items' list")

        items_list = [dict(it) for it in existing_items]
        by_rkey = {it["recordKey"]: idx for idx, it in enumerate(items_list) if it.get("recordKey")}
        by_city_cno = {}
        for idx, it in enumerate(items_list):
            if it.get("cityId") and it.get("controlNo"):
                by_city_cno.setdefault((it["cityId"], it["controlNo"]), []).append(idx)

        def _find_unique_city_cno_idx(target_cid, target_cno):
            hits = by_city_cno.get((target_cid, target_cno)) or []
            return hits[0] if len(hits) == 1 else None

        for p_idx, raw_item in enumerate(patch_data["items"]):
            if not isinstance(raw_item, dict):
                raise ValueError(f"patch.items[{p_idx}]: must be an object")
            inc = dict(raw_item)
            if inc.get("winnerCorpNo") == "":
                inc["winnerCorpNo"] = None
            cid = inc.get("cityId")
            if cid not in VALID_CITY_IDS:
                raise ValueError(f"patch.items[{p_idx}]: invalid cityId {cid!r}")
            cno = inc.get("controlNo")
            if not isinstance(cno, str) or not cno.strip():
                raise ValueError(f"patch.items[{p_idx}]: missing controlNo")
            cno = cno.strip()
            inc["controlNo"] = cno
            if not inc.get("recordKey"):
                cat = inc.get("category") or "その他"
                inc["recordKey"] = f"{cat}|{CITY_NAMES.get(cid, cid)}|{cno}"
                has_explicit_rkey = False
            else:
                has_explicit_rkey = True

            rkey = inc["recordKey"]
            match_idx = by_rkey.get(rkey)
            if match_idx is None and not has_explicit_rkey:
                match_idx = _find_unique_city_cno_idx(cid, cno)
            elif match_idx is None and has_explicit_rkey:
                # Backward-compat only when existing record has the exact same category
                cand_idx = _find_unique_city_cno_idx(cid, cno)
                if cand_idx is not None and items_list[cand_idx].get("category") == inc.get("category"):
                    match_idx = cand_idx

            is_cross = False
            if match_idx is None:
                cross_hit = _find_cross_channel_match(inc, items_list)
                if cross_hit is not None:
                    match_idx = by_rkey.get(cross_hit.get("recordKey"))
                    if match_idx is None:
                        match_idx = _find_unique_city_cno_idx(cross_hit.get("cityId"), cross_hit.get("controlNo"))
                    is_cross = True

            if match_idx is not None:
                prev = items_list[match_idx]
                merged = _merge_bid_records(
                    prev,
                    inc,
                    is_cross_channel=is_cross,
                    allow_status_downgrade=allow_status_downgrade,
                    allow_overwrite_participants=allow_overwrite_participants,
                )
                if _canon_bid(merged) == _canon_bid(prev):
                    unchanged_keys.append(prev.get("controlNo") or prev.get("recordKey"))
                    continue
                items_list[match_idx] = merged
                touched_items.append(merged)
                if is_cross:
                    cross_channel_merged.append({
                        "incomingControlNo": cno,
                        "incomingRecordKey": rkey,
                        "mergedIntoControlNo": prev.get("controlNo"),
                        "mergedIntoRecordKey": prev.get("recordKey"),
                        "cityId": cid,
                        "channel": _detect_channel(inc, channel),
                    })
                else:
                    updated_keys.append(merged.get("controlNo") or merged.get("recordKey"))
                    updated_rkeys.append(merged.get("recordKey") or merged.get("controlNo"))
            else:
                inc.setdefault("participants", [])
                inc.setdefault("sources", [])
                inc.setdefault("contractStatus", "UNKNOWN")
                inc.setdefault("amountBasis", "unknown" if inc.get("amount") is None else "total")
                inc.setdefault("verificationStatus", "UNVERIFIED")
                inc.setdefault("directLinkStatus", "portal_only")
                if not inc.get("sources") and inc.get("officialUrl"):
                    dls_rank = DIRECT_LINK_RANK.get(inc.get("directLinkStatus"), 0)
                    inc["sources"] = [{
                        "kind": "portal" if dls_rank == 0 else "city_hp",
                        "specificity": "direct" if dls_rank >= 2 else ("list" if dls_rank == 1 else "portal"),
                        "url": inc["officialUrl"],
                        "label": "埼玉県電子入札総合案内" if dls_rank == 0 else "自治体公式入札結果",
                    }]
                new_idx = len(items_list)
                items_list.append(inc)
                by_rkey[inc["recordKey"]] = new_idx
                by_city_cno.setdefault((cid, inc["controlNo"]), []).append(new_idx)
                touched_items.append(inc)
                added_keys.append(inc["controlNo"])
                added_rkeys.append(inc["recordKey"])

        # A-13: Auto-resolve existing UNKNOWN exceptions matched by newly added/updated items
        existing_exceptions, resolved_exceptions = _resolve_exception_matches(
            existing_exceptions, touched_items, channel_hint=channel
        )
        if resolved_exceptions:
            exceptions_changed = True

        # A-13: Upsert/resolve exceptions explicitly provided in patch
        if isinstance(patch_data.get("exceptions"), list):
            ex_map = {}
            ex_order = []
            for e in existing_exceptions:
                if not isinstance(e, dict):
                    continue
                ek = (e.get("cityId"), e.get("category"), e.get("channel"))
                ex_map[ek] = dict(e)
                ex_order.append(ek)
            for ex in patch_data["exceptions"]:
                if not isinstance(ex, dict):
                    raise ValueError("patch.exceptions entries must be objects")
                st = ex.get("status")
                if st == "DELETED":
                    raise ValueError("patch.exceptions: status='DELETED' must use patch.deletedRecords[]")
                ek = (ex.get("cityId"), ex.get("category"), ex.get("channel"))
                if st == "RESOLVED":
                    if ek in ex_map:
                        del ex_map[ek]
                        ex_order = [k for k in ex_order if k != ek]
                        exceptions_changed = True
                    continue
                if ek not in ex_map:
                    ex_map[ek] = dict(ex)
                    ex_order.append(ek)
                    exceptions_changed = True
                elif ex_map[ek] != ex:
                    ex_map[ek] = dict(ex)
                    exceptions_changed = True
            existing_exceptions = [ex_map[k] for k in ex_order if k in ex_map]

        # A-13: Union-merge deletedRecords by recordKey
        if isinstance(patch_data.get("deletedRecords"), list):
            del_seen = {dr.get("recordKey") for dr in existing_deleted if isinstance(dr, dict) and dr.get("recordKey")}
            for dr in patch_data["deletedRecords"]:
                if not isinstance(dr, dict):
                    raise ValueError("patch.deletedRecords entries must be objects")
                rk = dr.get("recordKey")
                if rk and rk not in del_seen:
                    rec = dict(dr)
                    rec.setdefault("status", "DELETED")
                    existing_deleted.append(rec)
                    del_seen.add(rk)
                    deleted_changed = True

        final_items = _sort_bids_items(items_list)
    else:
        final_items = _sort_bids_items(existing_items)

    _validate_bids_items(final_items)
    _validate_bids_exceptions_and_deleted(existing_exceptions, existing_deleted, final_items)

    has_data_changes = bool(added_keys or updated_keys or cross_channel_merged or exceptions_changed or deleted_changed)
    prev_updated = existing_bids.get("updatedAt")
    prev_reconciled = existing_bids.get("reconciledAt")

    if requested_reconciled_at:
        new_reconciled = requested_reconciled_at
    elif has_data_changes and requested_updated_at:
        new_reconciled = max(x for x in (prev_reconciled, requested_updated_at) if x)
    else:
        new_reconciled = prev_reconciled

    if requested_updated_at and (has_data_changes or updated_at or rebuild_index_only):
        new_updated = requested_updated_at
    else:
        new_updated = prev_updated
    # A-07 invariant: updatedAt must not lag behind reconciledAt when updating
    if new_reconciled and new_updated and new_reconciled > new_updated and (has_data_changes or requested_reconciled_at or requested_updated_at):
        new_updated = new_reconciled

    final_payload = {
        "updatedAt": new_updated,
        "reconciledAt": new_reconciled,
        "exceptions": existing_exceptions,
        "deletedRecords": existing_deleted,
        "items": final_items,
    }

    staged_files = []
    files_to_stage = {}

    if split_mode:
        index_payload, city_payloads = split_bids_payload(final_payload, cities)
        new_index_text = json.dumps(index_payload, ensure_ascii=False, indent=1) + "\n"
        idx_path = root / BIDS_INDEX_REL
        old_index_text = idx_path.read_text(encoding="utf-8") if idx_path.exists() else None
        if new_index_text != old_index_text:
            files_to_stage[BIDS_INDEX_REL.as_posix()] = new_index_text
        for cid, cpayload in city_payloads.items():
            crel = f"data/bids/{cid}.json"
            cpath = root / crel
            old_ctext = cpath.read_text(encoding="utf-8") if cpath.exists() else None
            new_ctext = json.dumps(cpayload, ensure_ascii=False, indent=1) + "\n"
            if new_ctext != old_ctext:
                files_to_stage[crel] = new_ctext
        manifest_bids_index = index_payload
    else:
        new_bids_text = json.dumps(final_payload, ensure_ascii=False, indent=1) + "\n"
        bpath = root / BIDS_LEGACY_REL
        old_bids_text = bpath.read_text(encoding="utf-8") if bpath.exists() else None
        if new_bids_text != old_bids_text:
            files_to_stage[BIDS_LEGACY_REL.as_posix()] = new_bids_text
        manifest_bids_index = final_payload

    size_overrides = {rel: len(text.encode("utf-8")) for rel, text in files_to_stage.items()}
    staged_manifest = build_manifest(
        root=root,
        bids_index=manifest_bids_index,
        file_size_overrides=size_overrides,
    )
    manifest_path = root / "data" / "manifest.json"
    old_manifest_text = manifest_path.read_text(encoding="utf-8") if manifest_path.exists() else None
    new_manifest_text = json.dumps(staged_manifest, ensure_ascii=False, indent=1) + "\n"
    if new_manifest_text != old_manifest_text:
        files_to_stage["data/manifest.json"] = new_manifest_text

    staged_files = sorted(files_to_stage.keys())

    with StagingBatch(root) as batch:
        for rel, text in files_to_stage.items():
            batch.stage_text(rel, text)
        if not dry_run and staged_files:
            batch.commit()

    return {
        "mode": "rebuild_index_only" if rebuild_index_only else "patch_bids",
        "format": "split" if split_mode else "legacy",
        "dryRun": dry_run,
        "changed": bool(staged_files),
        "added": len(added_keys),
        "updated": len(updated_keys),
        "crossChannelMerged": len(cross_channel_merged),
        "unchanged": len(unchanged_keys),
        "resolvedExceptions": resolved_exceptions,
        "total": len(final_items),
        "addedControlNos": added_keys,
        "updatedControlNos": updated_keys,
        "addedRecordKeys": added_rkeys,
        "updatedRecordKeys": updated_rkeys,
        "crossChannelMergedDetails": cross_channel_merged,
        "stagedFiles": staged_files,
        "writtenFiles": [] if dry_run else staged_files,
        "updatedAt": new_updated,
        "reconciledAt": new_reconciled,
        "manifestGeneratedAt": staged_manifest["generatedAt"],
    }


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Differentially patch public bids data with cross-channel dedup.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--input", help="Patch JSON file path")
    parser.add_argument("--updated-at", help="Override updatedAt ISO date (YYYY-MM-DD)")
    parser.add_argument("--reconciled-at", help="Override reconciledAt ISO date (YYYY-MM-DD)")
    parser.add_argument("--channel", choices=("auto", "ebid", "city_hp"), default="auto",
                        help="Source channel hint for cross-channel merge")
    parser.add_argument("--allow-status-downgrade", action="store_true",
                        help="Allow downgrading VERIFIED/VERIFIED_CORRECTED verificationStatus")
    parser.add_argument("--allow-overwrite-participants", action="store_true",
                        help="Allow replacing non-empty participants with empty/incomplete list")
    parser.add_argument("--rebuild-index-only", action="store_true",
                        help="Rebuild bids index/details and manifest.json deterministically")
    parser.add_argument("--dry-run", action="store_true", help="Validate and stage without writing files")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if args.rebuild_index_only:
            res = patch_bids(
                root=pathlib.Path(args.root),
                updated_at=args.updated_at,
                reconciled_at=args.reconciled_at,
                rebuild_index_only=True,
                dry_run=args.dry_run,
            )
        else:
            if not args.input:
                print("--input is required unless --rebuild-index-only is set", file=sys.stderr)
                return 2
            patch_data = _load_patch_payload(args.input)
            res = patch_bids(
                root=pathlib.Path(args.root),
                patch_data=patch_data,
                updated_at=args.updated_at,
                reconciled_at=args.reconciled_at,
                channel=args.channel,
                allow_status_downgrade=args.allow_status_downgrade,
                allow_overwrite_participants=args.allow_overwrite_participants,
                dry_run=args.dry_run,
            )
    except (ValueError, json.JSONDecodeError, FileNotFoundError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.format == "json":
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        tag = "DRY-RUN" if res["dryRun"] else ("UPDATED" if res["changed"] else "OK (unchanged)")
        print(
            f"{tag} {res['mode']} total={res['total']} "
            f"added={res['added']} updated={res['updated']} "
            f"crossChannelMerged={res['crossChannelMerged']} unchanged={res['unchanged']} "
            f"files={res['stagedFiles']}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
