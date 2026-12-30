#!/usr/bin/env python3
"""Analyze source-data updates and extract impacted sales proposals.

Compares two snapshots (git refs or directories) across all 4 source layers
(plans, budgets, bids, council), extracts:
  1. Direct impacts (via evidenceRefs, planSources, budgets.items[].proposalIds,
     and embedded bid control numbers).
  2. Candidate impacts from newly added bids, budget items, and newly added or
     promoted-to-confirmed council records (same cityId, keyword/service/dept/
     domain matching). New bids matching non-ordered proposals set
     orderedRisk=True.
  3. Embedded scan across all proposals' visible text for bid control numbers
     and monetary amounts, flagging nonexistent/unlinked controlNos and amounts
     that do not match any referenced bid or budget amount (drift candidates).

Optionally merges detected items idempotently into
state/proposal-review-queue.json (--write-queue). Never modifies
data/proposals.json.
"""
import argparse
import collections
import datetime
import hashlib
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from app_meta import PLAN_KEYS  # noqa: E402
from atomic_io import atomic_write_json, atomic_write_text  # noqa: E402
from bids_loader import (  # noqa: E402
    build_bid_lookup,
    get_bid_key,
    load_bids_from_git,
    load_bids_merged,
    resolve_bid_ref,
)
from council_loader import merge_council_maps  # noqa: E402
from sync_source_snapshots import (  # noqa: E402
    DEFAULT_SNAPSHOTS_REL,
    build_source_lookups,
    diff_proposal_source_snapshot,
)
from validate_data import (  # noqa: E402
    DEFAULT_PRODUCT_KEYWORDS_REL,
    DEFAULT_REVIEW_QUEUE_REL,
    REVIEW_QUEUE_PRIORITIES,
    REVIEW_QUEUE_STATUSES,
    SOURCE_HASH_RE,
    extract_bid_control_nos,
    extract_proposal_visible_text,
    match_product_keywords,
)

SOURCE_FILES = {
    "plans": "data/plans.json",
    "budgets": "data/budgets.json",
    "bids": "data/bids/index.json",
    "proposals": "data/proposals.json",
    "council_index": "data/council/index.json",
    "product_keywords": str(DEFAULT_PRODUCT_KEYWORDS_REL.as_posix()),
    "proposal_source_snapshots": str(DEFAULT_SNAPSHOTS_REL.as_posix()),
}
DEFAULT_REVIEW_SUMMARY_REL = pathlib.Path("state") / "proposal-review-summary.json"
DEFAULT_BID_WINDOW_DAYS = 365
UNVERIFIED_BID_STATUSES = frozenset({"UNVERIFIED", "NOT_FOUND_DELETE_RECOMMENDED", "SIMILAR_ONLY_HOLD"})

TRAILING_HASH_RE = re.compile(r":([0-9a-f]{8})$")

AMOUNT_RE = re.compile(r"(?<![A-Za-z0-9])([0-9][0-9,]*(?:\.[0-9]+)?)\s*(億円|万円|千円|円)")

DOMAIN_TERMS = (
    "道路台帳", "下水道台帳", "雨水台帳", "指定道路台帳", "台帳", "GIS", "ＧＩＳ",
    "ハザード", "内水", "水防", "洪水", "浸水", "橋梁", "橋りょう", "舗装", "空洞",
    "下水道", "上水道", "上下水道", "管路", "管渠", "耐震", "TVカメラ", "浄水場",
    "公共施設", "再編", "学校", "旧高麗", "公民館", "廃校", "跡地",
    "都市計画", "マスタープラン", "都市マス", "基礎調査", "区画整理", "駅北口",
    "測量", "地籍", "固定資産", "航空写真", "家屋図", "3D", "MMS", "森林",
    "RPA", "AI-OCR", "生成AI", "AI", "DX", "オープンデータ", "デジタル", "オンライン",
    "Park-PFI", "PPP", "公民連携", "中核市", "防災", "タブレット",
)

CHECK_FIELDS_MATRIX = {
    "bid_new": [
        "aiState", "isAlreadyOrdered", "title", "policyBasis.connectionNote",
        "whyNow.budgetBid", "summary30", "confidence.level", "confidence.reason",
        "checkQuestions[]", "unknowns[]", "evidenceRefs.bids", "internalNote", "lastVerifiedAt",
    ],
    "bid_modified": [
        "whyNow.budgetBid", "policyBasis.connectionNote", "summary30",
        "confidence.level", "confidence.reason", "checkQuestions[]",
        "evidenceRefs.bids", "internalNote", "lastVerifiedAt",
    ],
    "bid_removed": [
        "evidenceRefs.bids", "whyNow.budgetBid", "summary30",
        "confidence.level", "confidence.reason", "internalNote", "lastVerifiedAt",
    ],
    "council_confirmed": [
        "evidenceRefs.councils", "policyBasis.connectionNote", "whyNow.planDx",
        "summary30", "confidence.level", "confidence.reason",
        "checkQuestions[]", "unknowns[]", "lastVerifiedAt",
    ],
    "council_modified": [
        "evidenceRefs.councils", "policyBasis.connectionNote", "summary30",
        "confidence.level", "confidence.reason", "unknowns[]", "lastVerifiedAt",
    ],
    "budget_changed": [
        "evidenceRefs.budgets", "whyNow.budgetBid", "policyBasis.connectionNote",
        "summary30", "confidence.level", "confidence.reason",
        "unknowns[]", "checkQuestions[]", "lastVerifiedAt",
    ],
    "plan_changed": [
        "planSources[]", "evidenceRefs.plans", "whyNow.planDx",
        "policyBasis.policySummary", "summary30", "confidence.level", "confidence.reason",
        "checkQuestions[]", "unknowns[]", "officialUrl", "lastVerifiedAt",
    ],
    "mayor_policy_changed": [
        "policyBasis.status", "policyBasis.policySummary", "policyBasis.connectionNote",
        "officialUrl", "planSources[]", "whyNow.planDx", "summary30",
        "confidence.level", "confidence.reason", "unknowns[]", "lastVerifiedAt",
    ],
    "embedded_drift": [
        "whyNow.budgetBid", "policyBasis.connectionNote", "summary30",
        "confidence.reason", "evidenceRefs.bids", "lastVerifiedAt",
    ],
}


def _canon_hash(obj):
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]


def _normalize_council_for_hash(item):
    """Normalize omitted council defaults (category='general-question', closed=None) before hashing."""
    if not isinstance(item, dict):
        return item
    out = {}
    for k, v in item.items():
        if k == "category" and v in (None, "", "general-question"):
            continue
        if k == "closed" and v is None:
            continue
        out[k] = v
    return out


def _normalize_bid_for_hash(item):
    """Normalize omitted bid defaults (participantsIncomplete=False, etc.) before hashing."""
    if not isinstance(item, dict):
        return item
    out = {}
    for k, v in item.items():
        if k == "participantsCount":
            continue
        if k in ("participantsIncomplete", "dataQualityFlag", "deletionRecommended") and not v:
            continue
        out[k] = v
    return out


def _parse_iso_date_safe(val):
    if not isinstance(val, str) or len(val) < 10:
        return None
    try:
        return datetime.date.fromisoformat(val[:10])
    except ValueError:
        return None


def _source_hash(payload):
    return _canon_hash(payload)[:8]


def _base_queue_id(queue_id):
    if not isinstance(queue_id, str):
        return ""
    return TRAILING_HASH_RE.sub("", queue_id)


def _product_overlap(src_matches, prop_pk_map):
    if not src_matches or not prop_pk_map:
        return 0, [], []
    shared = [m for m in src_matches if m.get("id") in prop_pk_map]
    if not shared:
        return 0, [], []
    bonus = sum(3 if m.get("priority") == "重点" else 2 for m in shared)
    terms = sorted({kw for m in shared for kw in (m.get("matchedKeywords") or [])})
    return bonus, terms, shared


def _format_pk_summary(pk_matches):
    parts = []
    for m in pk_matches[:3]:
        prio = m.get("priority") or "通常"
        name = m.get("name") or m.get("id") or ""
        parts.append(f"{name}[{prio}]")
    suffix = f" 他{len(pk_matches) - 3}件" if len(pk_matches) > 3 else ""
    return " / ".join(parts) + suffix


def _normalize_text(text):
    import unicodedata
    return unicodedata.normalize("NFKC", str(text or "")).lower()


def _parse_amount_yen(num_str, unit):
    try:
        val = float(num_str.replace(",", ""))
    except ValueError:
        return None
    mult = {"円": 1, "千円": 1_000, "万円": 10_000, "億円": 100_000_000}.get(unit)
    if mult is None:
        return None
    return round(val * mult)


def extract_amounts(text):
    """Extract (raw_str, yen_int) tuples from text."""
    results = []
    for m in AMOUNT_RE.finditer(text or ""):
        yen = _parse_amount_yen(m.group(1), m.group(2))
        if yen is not None and yen > 0:
            results.append((m.group(0), yen))
    return results


def _read_json_if_exists(path):
    p = pathlib.Path(path)
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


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


def load_snapshot_from_dir(root_dir):
    root = pathlib.Path(root_dir)
    snap = {}
    for k, rel in SOURCE_FILES.items():
        if k == "bids":
            snap[k] = load_bids_merged(root)
        else:
            snap[k] = _read_json_if_exists(root / rel)
    details = {}
    ci = snap.get("council_index") or {}
    for city in ci.get("cities") or []:
        cid = city.get("cityId")
        if cid:
            d = _read_json_if_exists(root / f"data/council/{cid}.json")
            if d:
                details[cid] = d
    snap["council_details"] = details
    return snap


def load_snapshot_from_git(ref, repo_root=ROOT):
    snap = {}
    for k, rel in SOURCE_FILES.items():
        if k == "bids":
            snap[k] = load_bids_from_git(ref, repo_root)
        else:
            snap[k] = _read_json_from_git(ref, rel, repo_root)
    details = {}
    ci = snap.get("council_index") or {}
    for city in ci.get("cities") or []:
        cid = city.get("cityId")
        if cid:
            d = _read_json_from_git(ref, f"data/council/{cid}.json", repo_root)
            if d:
                details[cid] = d
    snap["council_details"] = details
    return snap


def _build_council_map(snap):
    """Merge council index items with detail fields when available (delta or legacy)."""
    return merge_council_maps(snap.get("council_index"), snap.get("council_details"))


def _budget_item_key(city_id, item):
    item_id = item.get("id") if isinstance(item, dict) else None
    if isinstance(item_id, str) and item_id.strip():
        return f"{city_id}:{item_id.strip()}"
    return f"{city_id}:{item.get('name') or ''}"


def _iter_budget_all_items(budget_obj):
    """Yield every budget item across current items[] and archives[].items[]."""
    if not isinstance(budget_obj, dict):
        return
    for it in budget_obj.get("items") or []:
        if isinstance(it, dict):
            yield it
    for arch in budget_obj.get("archives") or []:
        if not isinstance(arch, dict):
            continue
        for it in arch.get("items") or []:
            if isinstance(it, dict):
                yield it


def _extract_source_changes(before, after):
    changes = {
        "bids": {"added": [], "removed": [], "modified": []},
        "budgets": {"modified_cities": [], "added_items": [], "removed_items": [], "modified_items": []},
        "plans": {"modified_sections": []},
        "council": {"added": [], "removed": [], "promoted_confirmed": [], "modified": []},
    }

    # Bids (keyed by canonical recordKey, fallback controlNo)
    b_bids = {get_bid_key(b): b for b in (before.get("bids") or {}).get("items") or [] if get_bid_key(b)}
    a_bids = {get_bid_key(b): b for b in (after.get("bids") or {}).get("items") or [] if get_bid_key(b)}
    for rkey in sorted(set(a_bids) - set(b_bids)):
        changes["bids"]["added"].append(a_bids[rkey])
    for rkey in sorted(set(b_bids) - set(a_bids)):
        changes["bids"]["removed"].append(b_bids[rkey])
    for rkey in sorted(set(b_bids) & set(a_bids)):
        if _canon_hash(_normalize_bid_for_hash(b_bids[rkey])) != _canon_hash(_normalize_bid_for_hash(a_bids[rkey])):
            changes["bids"]["modified"].append({"before": b_bids[rkey], "after": a_bids[rkey]})

    # Budgets (current + archives[] items so archiving FY does not appear as item deletion)
    b_bud = {b.get("cityId"): b for b in (before.get("budgets") or {}).get("items") or [] if b.get("cityId")}
    a_bud = {b.get("cityId"): b for b in (after.get("budgets") or {}).get("items") or [] if b.get("cityId")}
    for cid in sorted(set(a_bud)):
        bi = b_bud.get(cid)
        ai = a_bud[cid]
        if bi is None or _canon_hash(bi) != _canon_hash(ai):
            changes["budgets"]["modified_cities"].append({"cityId": cid, "before": bi, "after": ai})
        b_items = {_budget_item_key(cid, it): it for it in _iter_budget_all_items(bi)}
        a_items = {_budget_item_key(cid, it): it for it in _iter_budget_all_items(ai)}
        for k in sorted(set(a_items) - set(b_items)):
            changes["budgets"]["added_items"].append({"cityId": cid, "item": a_items[k]})
        for k in sorted(set(b_items) - set(a_items)):
            changes["budgets"]["removed_items"].append({"cityId": cid, "item": b_items[k]})
        for k in sorted(set(b_items) & set(a_items)):
            if _canon_hash(b_items[k]) != _canon_hash(a_items[k]):
                changes["budgets"]["modified_items"].append(
                    {"cityId": cid, "before": b_items[k], "after": a_items[k]}
                )

    # Plans (section level)
    b_plans = {p.get("cityId"): p for p in (before.get("plans") or {}).get("items") or [] if p.get("cityId")}
    a_plans = {p.get("cityId"): p for p in (after.get("plans") or {}).get("items") or [] if p.get("cityId")}
    for cid in sorted(set(a_plans)):
        bp = b_plans.get(cid) or {}
        ap = a_plans[cid]
        for key in PLAN_KEYS:
            bs = bp.get(key)
            as_ = ap.get(key)
            if bs is None and as_ is None:
                continue
            if _canon_hash(bs) != _canon_hash(as_):
                changes["plans"]["modified_sections"].append({
                    "ref": f"{cid}:{key}",
                    "cityId": cid,
                    "planKey": key,
                    "before": bs,
                    "after": as_,
                })

    # Council (normalize omitted defaults before hashing to avoid format-only false positives)
    b_cou = _build_council_map(before)
    a_cou = _build_council_map(after)
    for cid in sorted(set(a_cou) - set(b_cou)):
        changes["council"]["added"].append(a_cou[cid])
    for cid in sorted(set(b_cou) - set(a_cou)):
        changes["council"]["removed"].append(b_cou[cid])
    for cid in sorted(set(b_cou) & set(a_cou)):
        bc = b_cou[cid]
        ac = a_cou[cid]
        if bc.get("status") != "confirmed" and ac.get("status") == "confirmed":
            changes["council"]["promoted_confirmed"].append({"before": bc, "after": ac})
        elif _canon_hash(_normalize_council_for_hash(bc)) != _canon_hash(_normalize_council_for_hash(ac)):
            changes["council"]["modified"].append({"before": bc, "after": ac})

    return changes


def _proposal_tokens(prop):
    tokens = set()
    for field in ("keywords", "services"):
        for val in prop.get(field) or []:
            norm = _normalize_text(val).strip()
            if len(norm) >= 2:
                tokens.add(norm)
            for dt in DOMAIN_TERMS:
                if _normalize_text(dt) in norm:
                    tokens.add(_normalize_text(dt))
    dept = _normalize_text(prop.get("targetDept") or "")
    for seg in re.split(r"[・、,\s/（）()]+", dept):
        if len(seg) >= 2:
            tokens.add(seg)
    title_norm = _normalize_text(prop.get("title") or "")
    for dt in DOMAIN_TERMS:
        ndt = _normalize_text(dt)
        if ndt in title_norm:
            tokens.add(ndt)
    return tokens


def _match_score(text, prop, extra_terms=None):
    hay = _normalize_text(text)
    if extra_terms:
        hay += " " + " ".join(_normalize_text(x) for x in extra_terms if x)
    prop_toks = _proposal_tokens(prop)
    matched = sorted(tok for tok in prop_toks if tok and tok in hay)
    score = 0
    for tok in matched:
        if any(_normalize_text(k) == tok for k in prop.get("keywords") or []):
            score += 3
        elif len(tok) >= 4:
            score += 2
        else:
            score += 1
    return score, matched


def scan_embedded_references(after_snap):
    """Scan all proposals' visible text for embedded bid controlNos and amounts."""
    bids_by_rkey, bids_by_cno_list = build_bid_lookup((after_snap.get("bids") or {}).get("items") or [])
    budgets_by_city = {
        b.get("cityId"): b
        for b in (after_snap.get("budgets") or {}).get("items") or []
        if b.get("cityId")
    }
    proposals = (after_snap.get("proposals") or {}).get("items") or []

    control_issues = []
    amount_drifts = []
    total_amounts_scanned = 0
    total_control_nos_scanned = 0

    for prop in proposals:
        pid = prop.get("id")
        pcity = prop.get("cityId")
        refs = prop.get("evidenceRefs") or {}
        ev_bids = set(refs.get("bids") or [])
        ev_budgets = set(refs.get("budgets") or [])
        visible = extract_proposal_visible_text(prop)

        # Embedded control numbers
        cnos = extract_bid_control_nos(visible)
        total_control_nos_scanned += len(cnos)
        for cno in cnos:
            matched_bids = bids_by_cno_list.get(cno) or []
            if not matched_bids:
                control_issues.append({
                    "proposalId": pid,
                    "cityId": pcity,
                    "controlNo": cno,
                    "issue": "nonexistent_in_bids",
                })
            elif cno not in ev_bids and not any(b.get("recordKey") in ev_bids for b in matched_bids):
                control_issues.append({
                    "proposalId": pid,
                    "cityId": pcity,
                    "controlNo": cno,
                    "issue": "missing_from_evidenceRefs_bids",
                })

        # Known reference amounts (bids + budgets for this proposal)
        ref_bid_amounts = set()
        ref_bid_exact = []
        for bref in ev_bids:
            b = resolve_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=pcity)
            if b:
                amt = b.get("amount")
                if isinstance(amt, (int, float)) and not isinstance(amt, bool):
                    val = round(amt)
                    ref_bid_amounts.add(val)
                    ref_bid_exact.append(val)
                for _, yen in extract_amounts(str(b.get("priceBasis") or "")):
                    ref_bid_amounts.add(yen)
        # Allow exact sums of referenced bids (e.g. "計713万円" for 3 survey bids)
        if 2 <= len(ref_bid_exact) <= 8:
            from itertools import combinations
            for r in range(2, len(ref_bid_exact) + 1):
                for combo in combinations(ref_bid_exact, r):
                    ref_bid_amounts.add(sum(combo))

        ref_budget_amounts = set()
        bud_city_obj = budgets_by_city.get(pcity)
        if bud_city_obj and ev_budgets:
            if pcity in ev_budgets:
                for field in ("title", "amount", "note"):
                    for _, yen in extract_amounts(str(bud_city_obj.get(field) or "")):
                        ref_budget_amounts.add(yen)
                for arch in bud_city_obj.get("archives") or []:
                    if isinstance(arch, dict):
                        for field in ("title", "amount", "note"):
                            for _, yen in extract_amounts(str(arch.get(field) or "")):
                                ref_budget_amounts.add(yen)
            for bit in _iter_budget_all_items(bud_city_obj):
                bit_id = bit.get("id")
                if pid in (bit.get("proposalIds") or []) or (bit_id and bit_id in ev_budgets):
                    for _, yen in extract_amounts(str(bit.get("amount") or "")):
                        ref_budget_amounts.add(yen)

        known_amounts = ref_bid_amounts | ref_budget_amounts
        # Compare bid-specific amounts and budget-specific amounts in visible text
        wn = prop.get("whyNow") if isinstance(prop.get("whyNow"), dict) else {}
        pb = prop.get("policyBasis") if isinstance(prop.get("policyBasis"), dict) else {}
        amount_texts = "\n".join([
            str(wn.get("budgetBid") or ""),
            str(pb.get("connectionNote") or ""),
            str(prop.get("summary30") or ""),
        ])
        for raw_amt, yen in extract_amounts(amount_texts):
            total_amounts_scanned += 1
            # Skip broad multi-year council estimates like "260億円" if not in bids/budgets
            if yen >= 10_000_000_000 and raw_amt.endswith("億円"):
                if known_amounts and any(
                    k == yen or (k > 0 and abs(k - yen) / k <= 0.005)
                    for k in known_amounts
                ):
                    continue
                continue
            if not known_amounts:
                amount_drifts.append({
                    "proposalId": pid,
                    "cityId": pcity,
                    "rawAmount": raw_amt,
                    "amountYen": yen,
                    "hasBudgetRef": bool(ev_budgets),
                    "reason": "参照入札・予算が未紐付けのまま本文に金額が記載されています（原典紐付け要確認）",
                })
                continue
            # Check exact or within 0.5% rounding tolerance (e.g. 2,702.28万円 vs 27,022,800円)
            matched = any(
                k == yen or (k > 0 and abs(k - yen) / k <= 0.005)
                for k in known_amounts
            )
            if not matched:
                amount_drifts.append({
                    "proposalId": pid,
                    "cityId": pcity,
                    "rawAmount": raw_amt,
                    "amountYen": yen,
                    "hasBudgetRef": bool(ev_budgets),
                    "reason": "参照入札・予算の金額と一致しない本文埋め込み金額（旧値残存・未確認別資料の可能性）",
                })

    # Deduplicate amount_drifts by (proposalId, rawAmount)
    seen_ad = set()
    dedup_drifts = []
    for d in amount_drifts:
        key = (d["proposalId"], d["rawAmount"])
        if key not in seen_ad:
            seen_ad.add(key)
            dedup_drifts.append(d)

    return {
        "totalControlNosScanned": total_control_nos_scanned,
        "totalAmountsScanned": total_amounts_scanned,
        "controlIssues": control_issues,
        "amountDrifts": dedup_drifts,
    }


def analyze_impact(
    before,
    after,
    today=None,
    product_keywords=None,
    since_open_date=None,
    bid_window_days=DEFAULT_BID_WINDOW_DAYS,
    include_unverified_bids=False,
):
    today_str = today or datetime.date.today().isoformat()
    today_date = _parse_iso_date_safe(today_str) or datetime.date.today()

    # Resolve openDate lower bound for candidate/product_keyword bid screening (default: last 365 days)
    bid_cutoff_date = None
    if isinstance(since_open_date, str) and since_open_date.strip():
        if since_open_date.strip().lower() != "all":
            bid_cutoff_date = datetime.date.fromisoformat(since_open_date.strip())
    elif bid_window_days is not None and bid_window_days > 0:
        bid_cutoff_date = today_date - datetime.timedelta(days=int(bid_window_days))

    changes = _extract_source_changes(before, after)
    proposals = (after.get("proposals") or {}).get("items") or []
    proposals_by_city = collections.defaultdict(list)
    for p in proposals:
        proposals_by_city[p.get("cityId")].append(p)

    # Load product keywords ledger (explicit argument overrides snapshot)
    if product_keywords is None:
        pk_raw = after.get("product_keywords")
        pk_items = pk_raw.get("items") if isinstance(pk_raw, dict) else (pk_raw if isinstance(pk_raw, list) else [])
    elif isinstance(product_keywords, dict):
        pk_items = product_keywords.get("items") or []
    elif isinstance(product_keywords, list):
        pk_items = product_keywords
    else:
        pk_items = []

    # Precompute product keyword matches for each proposal
    prop_pk_by_id = {}
    for p in proposals:
        pid = p.get("id")
        if not pid:
            continue
        wn = p.get("whyNow") if isinstance(p.get("whyNow"), dict) else {}
        ptxt = " ".join([
            str(p.get("title") or ""),
            str(p.get("summary30") or ""),
            " ".join(str(x) for x in (p.get("keywords") or []) if isinstance(x, str)),
            " ".join(str(x) for x in (p.get("services") or []) if isinstance(x, str)),
            str(wn.get("planDx") or ""),
            str(wn.get("budgetBid") or ""),
        ])
        pm = match_product_keywords(ptxt, pk_items) if pk_items else []
        prop_pk_by_id[pid] = {m["id"]: m for m in pm if m.get("id")}

    # Reverse index for budgets.items[].proposalIds (across current + archives[])
    budget_item_proposals = collections.defaultdict(set)
    for b in (after.get("budgets") or {}).get("items") or []:
        cid = b.get("cityId")
        for bit in _iter_budget_all_items(b):
            for pid in bit.get("proposalIds") or []:
                budget_item_proposals[cid].add(pid)

    direct_impacts = []
    candidate_impacts = []
    seen_direct = set()
    seen_cand = set()
    filter_stats = {
        "bidCutoffDate": bid_cutoff_date.isoformat() if bid_cutoff_date else None,
        "includeUnverifiedBids": bool(include_unverified_bids),
        "skippedOldBids": 0,
        "skippedUnverifiedBids": 0,
    }

    def add_direct(prop, source_layer, source_id, trigger, reason, priority="high", ordered_risk=False,
                   source_hash=None, product_matches=None):
        pid = prop.get("id")
        sh = source_hash or _source_hash({"proposalId": pid, "sourceLayer": source_layer, "sourceId": source_id, "trigger": trigger})
        key = (pid, source_layer, source_id, trigger, sh)
        if key in seen_direct:
            return
        seen_direct.add(key)
        entry = {
            "queueId": f"direct:{pid}:{source_layer}:{source_id}:{trigger}:{sh}",
            "kind": "direct",
            "proposalId": pid,
            "cityId": prop.get("cityId"),
            "aiState": prop.get("aiState"),
            "sourceLayer": source_layer,
            "sourceId": source_id,
            "trigger": trigger,
            "sourceHash": sh,
            "priority": priority,
            "orderedRisk": bool(ordered_risk),
            "reason": reason,
            "checkFields": CHECK_FIELDS_MATRIX.get(trigger, ["summary30", "lastVerifiedAt"]),
            "detectedAt": today_str,
        }
        if product_matches:
            entry["productMatches"] = product_matches
        direct_impacts.append(entry)

    def add_candidate(prop, source_layer, source_id, trigger, score, matched, reason, ordered_risk=False,
                      source_hash=None, product_matches=None, priority_override=None):
        pid = prop.get("id")
        if any(d["proposalId"] == pid and d["sourceLayer"] == source_layer and d["sourceId"] == source_id for d in direct_impacts):
            return
        sh = source_hash or _source_hash({"proposalId": pid, "sourceLayer": source_layer, "sourceId": source_id, "trigger": trigger})
        key = (pid, source_layer, source_id, trigger, sh)
        if key in seen_cand:
            return
        seen_cand.add(key)
        priority = priority_override or ("high" if ordered_risk or score >= 5 else ("medium" if score >= 3 else "low"))
        entry = {
            "queueId": f"cand:{pid}:{source_layer}:{source_id}:{trigger}:{sh}",
            "kind": "candidate_ordered_risk" if ordered_risk else "candidate",
            "proposalId": pid,
            "cityId": prop.get("cityId"),
            "aiState": prop.get("aiState"),
            "sourceLayer": source_layer,
            "sourceId": source_id,
            "trigger": trigger,
            "sourceHash": sh,
            "priority": priority,
            "orderedRisk": bool(ordered_risk),
            "score": score,
            "matchedTerms": matched,
            "reason": reason,
            "checkFields": CHECK_FIELDS_MATRIX.get(trigger, ["summary30", "lastVerifiedAt"]),
            "detectedAt": today_str,
        }
        if product_matches:
            entry["productMatches"] = product_matches
        candidate_impacts.append(entry)

    def add_product_keyword_match(city_id, source_layer, source_id, trigger, pk_matches, reason,
                                  source_hash, ordered_risk=False, priority_override=None):
        key = (None, source_layer, source_id, trigger, source_hash)
        if key in seen_cand:
            return
        seen_cand.add(key)
        has_focus = any(m.get("priority") == "重点" for m in pk_matches)
        score = sum(3 if m.get("priority") == "重点" else 2 for m in pk_matches)
        terms = sorted({kw for m in pk_matches for kw in (m.get("matchedKeywords") or [])})
        candidate_impacts.append({
            "queueId": f"pk:{city_id}:{source_layer}:{source_id}:{trigger}:{source_hash}",
            "kind": "product_keyword_match",
            "proposalId": None,
            "cityId": city_id,
            "aiState": None,
            "sourceLayer": source_layer,
            "sourceId": source_id,
            "trigger": trigger,
            "sourceHash": source_hash,
            "priority": priority_override or ("high" if has_focus else "medium"),
            "orderedRisk": bool(ordered_risk),
            "score": score,
            "matchedTerms": terms,
            "productMatches": pk_matches,
            "reason": reason,
            "checkFields": CHECK_FIELDS_MATRIX.get(trigger, ["summary30", "lastVerifiedAt"]),
            "detectedAt": today_str,
        })

    # 1. Bids changes
    for b in changes["bids"]["added"]:
        rkey = get_bid_key(b)
        cno = b.get("controlNo")
        bc = b.get("cityId")
        bid_hash = _source_hash(_normalize_bid_for_hash(b))
        match_text = f"{b.get('title') or ''} {b.get('office') or ''} {b.get('category') or ''}"
        pk_matches = match_product_keywords(b.get("title") or "", pk_items) if pk_items else []

        # Direct evidence links are always evaluated regardless of openDate/verificationStatus
        matched_any_proposal = False
        for prop in proposals_by_city.get(bc, []):
            ev_bids = set((prop.get("evidenceRefs") or {}).get("bids") or [])
            visible = extract_proposal_visible_text(prop)
            is_ordered = bool(prop.get("isAlreadyOrdered") or prop.get("aiState") == "ordered_follow")
            if rkey in ev_bids or cno in ev_bids or (cno and cno in extract_bid_control_nos(visible)):
                add_direct(
                    prop, "bids", rkey, "bid_new",
                    f"新規追加された入札 {cno}（{b.get('title')} / {b.get('winner')}）を参照しています。",
                    priority="high",
                    ordered_risk=(not is_ordered),
                    source_hash=bid_hash,
                    product_matches=pk_matches or None,
                )
                matched_any_proposal = True

        # Candidate & product_keyword_match screening applies openDate lower bound and UNVERIFIED guard
        open_date = _parse_iso_date_safe(b.get("openDate"))
        if bid_cutoff_date is not None and open_date is not None and open_date < bid_cutoff_date:
            filter_stats["skippedOldBids"] += 1
            continue

        is_unverified = b.get("verificationStatus") in UNVERIFIED_BID_STATUSES
        if is_unverified and not include_unverified_bids:
            filter_stats["skippedUnverifiedBids"] += 1
            continue

        for prop in proposals_by_city.get(bc, []):
            pid = prop.get("id")
            ev_bids = set((prop.get("evidenceRefs") or {}).get("bids") or [])
            visible = extract_proposal_visible_text(prop)
            if rkey in ev_bids or cno in ev_bids or (cno and cno in extract_bid_control_nos(visible)):
                continue
            is_ordered = bool(prop.get("isAlreadyOrdered") or prop.get("aiState") == "ordered_follow")
            score, matched = _match_score(match_text, prop)
            pk_bonus, pk_terms, shared_pk = _product_overlap(pk_matches, prop_pk_by_id.get(pid))
            score += pk_bonus
            if pk_terms:
                matched = sorted(set(matched) | set(pk_terms))
            if score >= 2:
                ordered_risk = False if is_unverified else (not is_ordered)
                pk_note = f" / 商材一致: {_format_pk_summary(shared_pk)}" if shared_pk else ""
                unver_note = "（原票未照合・低優先）" if is_unverified else ""
                add_candidate(
                    prop, "bids", rkey, "bid_new", score, matched,
                    f"同一自治体の新規落札 {cno}（{b.get('title')} / 落札: {b.get('winner')} / 一致語: {', '.join(matched)}{pk_note}）{unver_note}。"
                    + ("既発注化要注意。" if ordered_risk else "関連案件の確認候補。"),
                    ordered_risk=ordered_risk,
                    source_hash=bid_hash,
                    product_matches=(shared_pk or pk_matches or None),
                    priority_override="low" if is_unverified else None,
                )
                matched_any_proposal = True
        if not matched_any_proposal and pk_matches and bc:
            unver_note = "（原票未照合・低優先）" if is_unverified else ""
            add_product_keyword_match(
                bc, "bids", rkey, "bid_new", pk_matches,
                f"既存仮説に未紐付けの新規落札 {cno}（{b.get('title')} / 落札: {b.get('winner')}）が商材台帳に一致（{_format_pk_summary(pk_matches)}）{unver_note}。新規仮説候補として確認。",
                source_hash=bid_hash,
                ordered_risk=False,
                priority_override="low" if is_unverified else None,
            )

    for pair in changes["bids"]["modified"]:
        b = pair["after"]
        rkey = get_bid_key(b)
        cno = b.get("controlNo")
        bc = b.get("cityId")
        bid_hash = _source_hash(b)
        for prop in proposals_by_city.get(bc, []):
            ev_bids = set((prop.get("evidenceRefs") or {}).get("bids") or [])
            visible = extract_proposal_visible_text(prop)
            if rkey in ev_bids or cno in ev_bids or (cno and cno in extract_bid_control_nos(visible)):
                add_direct(
                    prop, "bids", rkey, "bid_modified",
                    f"参照入札 {cno}（{b.get('title')}）の内容が変更されました。",
                    priority="medium",
                    source_hash=bid_hash,
                )

    for b in changes["bids"]["removed"]:
        rkey = get_bid_key(b)
        cno = b.get("controlNo")
        bc = b.get("cityId")
        bid_hash = _source_hash({"removed": True, "before": b})
        for prop in proposals_by_city.get(bc, []):
            ev_bids = set((prop.get("evidenceRefs") or {}).get("bids") or [])
            if rkey in ev_bids or cno in ev_bids:
                add_direct(
                    prop, "bids", rkey, "bid_removed",
                    f"参照入札 {cno}（{b.get('title')}）が削除されています。",
                    priority="high",
                    source_hash=bid_hash,
                )

    # 2. Budgets changes
    for mod in changes["budgets"]["modified_cities"]:
        cid = mod["cityId"]
        bud_hash = _source_hash(mod["after"])
        for prop in proposals_by_city.get(cid, []):
            ev_bud = set((prop.get("evidenceRefs") or {}).get("budgets") or [])
            if cid in ev_bud or prop.get("id") in budget_item_proposals.get(cid, set()):
                add_direct(
                    prop, "budgets", cid, "budget_changed",
                    f"参照予算（{cid}）が更新されました。金額・議決状況・items[]の整合を確認してください。",
                    priority="high",
                    source_hash=bud_hash,
                )

    for entry in changes["budgets"]["added_items"]:
        cid = entry["cityId"]
        bit = entry["item"]
        bname = bit.get("name") or ""
        bkey = _budget_item_key(cid, bit)
        bit_hash = _source_hash(bit)
        linked_pids = set(bit.get("proposalIds") or [])
        for prop in proposals_by_city.get(cid, []):
            if prop.get("id") in linked_pids:
                add_direct(
                    prop, "budgets", bkey, "budget_changed",
                    f"予算明細「{bname}」({bit.get('amount')})が新規追加され、本仮説に紐付けられました。",
                    priority="high",
                    source_hash=bit_hash,
                )
            else:
                score, matched = _match_score(bname, prop)
                if score >= 2:
                    add_candidate(
                        prop, "budgets", bkey, "budget_changed", score, matched,
                        f"同一自治体の新規予算明細「{bname}」({bit.get('amount')})がキーワード一致（{', '.join(matched)}）。",
                        source_hash=bit_hash,
                    )

    for entry in changes["budgets"]["modified_items"]:
        cid = entry["cityId"]
        before_bit = entry["before"]
        after_bit = entry["after"]
        bname = after_bit.get("name") or before_bit.get("name") or ""
        bkey = _budget_item_key(cid, after_bit)
        bit_hash = _source_hash(after_bit)
        linked_pids = set(before_bit.get("proposalIds") or []) | set(after_bit.get("proposalIds") or [])
        for prop in proposals_by_city.get(cid, []):
            if prop.get("id") in linked_pids:
                add_direct(
                    prop, "budgets", bkey, "budget_changed",
                    f"参照予算明細「{bname}」({after_bit.get('amount')})が更新されました。金額・名称・紐付けを確認してください。",
                    priority="high",
                    source_hash=bit_hash,
                )

    for entry in changes["budgets"]["removed_items"]:
        cid = entry["cityId"]
        bit = entry["item"]
        bname = bit.get("name") or ""
        bkey = _budget_item_key(cid, bit)
        bit_hash = _source_hash({"removed": True, "before": bit})
        linked_pids = set(bit.get("proposalIds") or [])
        for prop in proposals_by_city.get(cid, []):
            if prop.get("id") in linked_pids:
                add_direct(
                    prop, "budgets", bkey, "budget_changed",
                    f"参照予算明細「{bname}」が削除されました。evidenceRefs・本文金額の整合を確認してください。",
                    priority="high",
                    source_hash=bit_hash,
                )

    # 3. Plans changes
    for sec in changes["plans"]["modified_sections"]:
        ref = sec["ref"]
        cid = sec["cityId"]
        key = sec["planKey"]
        sec_hash = _source_hash(sec["after"])
        trigger = "mayor_policy_changed" if key == "mayorPolicy" else "plan_changed"
        for prop in proposals_by_city.get(cid, []):
            ev_plans = set((prop.get("evidenceRefs") or {}).get("plans") or [])
            ps_refs = {ps.get("ref") for ps in prop.get("planSources") or [] if isinstance(ps, dict)}
            if ref in ev_plans or ref in ps_refs:
                add_direct(
                    prop, "plans", ref, trigger,
                    f"参照計画セクション {ref} が更新されました。頁・引用・status・本文要約を再照合してください。",
                    priority="high" if key == "mayorPolicy" else "medium",
                    source_hash=sec_hash,
                )

    # 4. Council changes
    for c_item in changes["council"]["added"]:
        cid = c_item.get("id")
        cc = c_item.get("cityId")
        c_hash = _source_hash(c_item)
        is_conf = c_item.get("status") == "confirmed"
        text = f"{c_item.get('theme') or ''} {c_item.get('questionSummary') or ''} {c_item.get('answerSummary') or ''}"
        pk_matches = match_product_keywords(text, pk_items) if (is_conf and pk_items) else []
        matched_any_proposal = False
        for prop in proposals_by_city.get(cc, []):
            pid = prop.get("id")
            ev_c = set((prop.get("evidenceRefs") or {}).get("councils") or [])
            if cid in ev_c:
                add_direct(
                    prop, "council", cid, "council_confirmed" if is_conf else "council_modified",
                    f"参照議会 {cid} が追加・更新されました（status={c_item.get('status')}）。",
                    priority="high" if is_conf else "medium",
                    source_hash=c_hash,
                    product_matches=pk_matches or None,
                )
                matched_any_proposal = True
            elif is_conf:
                score, matched = _match_score(text, prop, c_item.get("pascoFields"))
                pk_bonus, pk_terms, shared_pk = _product_overlap(pk_matches, prop_pk_by_id.get(pid))
                score += pk_bonus
                if pk_terms:
                    matched = sorted(set(matched) | set(pk_terms))
                if score >= 3 or bool(shared_pk):
                    pk_note = f" / 商材一致: {_format_pk_summary(shared_pk)}" if shared_pk else ""
                    add_candidate(
                        prop, "council", cid, "council_confirmed", score, matched,
                        f"同一自治体の新規confirmed議会 {cid}（{c_item.get('theme')} / 一致語: {', '.join(matched)}{pk_note}）。",
                        source_hash=c_hash,
                        product_matches=(shared_pk or pk_matches or None),
                    )
                    matched_any_proposal = True
        if is_conf and not matched_any_proposal and pk_matches and cc:
            add_product_keyword_match(
                cc, "council", cid, "council_confirmed", pk_matches,
                f"既存仮説に未紐付けの新規confirmed議会 {cid}（{c_item.get('theme')}）が商材台帳に一致（{_format_pk_summary(pk_matches)}）。新規仮説候補として確認。",
                source_hash=c_hash,
                ordered_risk=False,
            )

    for pair in changes["council"]["promoted_confirmed"]:
        c_item = pair["after"]
        cid = c_item.get("id")
        cc = c_item.get("cityId")
        c_hash = _source_hash(c_item)
        text = f"{c_item.get('theme') or ''} {c_item.get('questionSummary') or ''} {c_item.get('answerSummary') or ''}"
        pk_matches = match_product_keywords(text, pk_items) if pk_items else []
        matched_any_proposal = False
        for prop in proposals_by_city.get(cc, []):
            pid = prop.get("id")
            ev_c = set((prop.get("evidenceRefs") or {}).get("councils") or [])
            if cid in ev_c:
                add_direct(
                    prop, "council", cid, "council_confirmed",
                    f"参照議会 {cid}（{c_item.get('theme')}）が confirmed に昇格しました。答弁内容・確度・未確認事項を見直してください。",
                    priority="high",
                    source_hash=c_hash,
                    product_matches=pk_matches or None,
                )
                matched_any_proposal = True
            else:
                score, matched = _match_score(text, prop, c_item.get("pascoFields"))
                pk_bonus, pk_terms, shared_pk = _product_overlap(pk_matches, prop_pk_by_id.get(pid))
                score += pk_bonus
                if pk_terms:
                    matched = sorted(set(matched) | set(pk_terms))
                if score >= 3 or bool(shared_pk):
                    pk_note = f" / 商材一致: {_format_pk_summary(shared_pk)}" if shared_pk else ""
                    add_candidate(
                        prop, "council", cid, "council_confirmed", score, matched,
                        f"同一自治体の議会 {cid}（{c_item.get('theme')}）が confirmed 昇格（一致語: {', '.join(matched)}{pk_note}）。",
                        source_hash=c_hash,
                        product_matches=(shared_pk or pk_matches or None),
                    )
                    matched_any_proposal = True
        if not matched_any_proposal and pk_matches and cc:
            add_product_keyword_match(
                cc, "council", cid, "council_confirmed", pk_matches,
                f"既存仮説に未紐付けのconfirmed昇格議会 {cid}（{c_item.get('theme')}）が商材台帳に一致（{_format_pk_summary(pk_matches)}）。新規仮説候補として確認。",
                source_hash=c_hash,
                ordered_risk=False,
            )

    for pair in changes["council"]["modified"]:
        c_item = pair["after"]
        cid = c_item.get("id")
        cc = c_item.get("cityId")
        c_hash = _source_hash(c_item)
        for prop in proposals_by_city.get(cc, []):
            ev_c = set((prop.get("evidenceRefs") or {}).get("councils") or [])
            if cid in ev_c:
                add_direct(
                    prop, "council", cid, "council_modified",
                    f"参照議会 {cid}（{c_item.get('theme')}）の内容が更新されました（status={c_item.get('status')}）。",
                    priority="medium",
                    source_hash=c_hash,
                )

    for c_item in changes["council"]["removed"]:
        cid = c_item.get("id")
        cc = c_item.get("cityId")
        c_hash = _source_hash({"removed": True, "before": c_item})
        for prop in proposals_by_city.get(cc, []):
            ev_c = set((prop.get("evidenceRefs") or {}).get("councils") or [])
            if cid in ev_c:
                add_direct(
                    prop, "council", cid, "council_modified",
                    f"参照議会 {cid} が削除されています。",
                    priority="high",
                    source_hash=c_hash,
                )

    # 5. Embedded scan (always runs on target snapshot)
    embedded = scan_embedded_references(after)
    for issue in embedded["controlIssues"]:
        pid = issue["proposalId"]
        prop = next((p for p in proposals if p.get("id") == pid), None)
        if prop:
            add_direct(
                prop, "bids", issue["controlNo"], "embedded_drift",
                f"本文埋め込み管理番号 {issue['controlNo']} に不整合（{issue['issue']}）。",
                priority="high",
                source_hash=_source_hash({"controlNo": issue["controlNo"], "issue": issue["issue"]}),
            )
    for drift in embedded["amountDrifts"]:
        pid = drift["proposalId"]
        prop = next((p for p in proposals if p.get("id") == pid), None)
        if prop:
            add_direct(
                prop, "budgets", f"amount:{drift['rawAmount']}", "embedded_drift",
                f"本文埋め込み金額 {drift['rawAmount']} が参照入札・予算金額と一致しません（旧値残存・未確認別資料の可能性）。",
                priority="medium",
                source_hash=_source_hash({"rawAmount": drift["rawAmount"], "amountYen": drift["amountYen"]}),
            )

    # 6. sourceSnapshot drift scan (always runs on target snapshot)
    after_lookups = build_source_lookups(after)
    snapshot_drifts = []
    for prop in proposals:
        if not isinstance(prop, dict):
            continue
        snapshot_drifts.extend(
            diff_proposal_source_snapshot(prop, after, lookups=after_lookups, include_captured_at=False)
        )

    # Sort deterministically
    prio_rank = {"high": 0, "medium": 1, "low": 2}
    direct_impacts.sort(key=lambda x: (prio_rank.get(x["priority"], 9), x.get("proposalId") or "", x["sourceLayer"], x["sourceId"]))
    candidate_impacts.sort(key=lambda x: (0 if x["orderedRisk"] else 1, -x.get("score", 0), x.get("proposalId") or "", x["sourceId"]))

    return {
        "generatedAt": today_str,
        "filterStats": filter_stats,
        "sourceChanges": {
            "bids": {k: len(v) for k, v in changes["bids"].items()},
            "budgets": {k: len(v) for k, v in changes["budgets"].items()},
            "plans": {k: len(v) for k, v in changes["plans"].items()},
            "council": {k: len(v) for k, v in changes["council"].items()},
        },
        "directImpacts": direct_impacts,
        "candidateImpacts": candidate_impacts,
        "embeddedScan": embedded,
        "snapshotDrifts": snapshot_drifts,
        "summary": {
            "directCount": len(direct_impacts),
            "candidateCount": len(candidate_impacts),
            "productKeywordMatchCount": sum(
                1 for x in candidate_impacts if x.get("kind") == "product_keyword_match"
            ),
            "orderedRiskCount": sum(1 for x in direct_impacts + candidate_impacts if x.get("orderedRisk")),
            "controlIssueCount": len(embedded["controlIssues"]),
            "amountDriftCount": len(embedded["amountDrifts"]),
            "snapshotDriftCount": len(snapshot_drifts),
        },
    }


def build_review_queue_summary(queue_payload):
    """Build lightweight frontend summary from full state/proposal-review-queue.json.

    Includes only aggregate counts and active (open/in_review) items tied to an
    existing proposalId, keeping frontend/SW payload tiny even if queue history grows.
    """
    items = (queue_payload or {}).get("items") or []
    summary = _recompute_queue_summary(items)
    active_proposal_items = []
    for it in items:
        if not isinstance(it, dict):
            continue
        if it.get("status") not in ("open", "in_review"):
            continue
        pid = it.get("proposalId")
        if not isinstance(pid, str) or not pid.strip():
            continue
        active_proposal_items.append({
            "queueId": it.get("queueId"),
            "proposalId": pid,
            "cityId": it.get("cityId"),
            "status": it.get("status"),
            "priority": it.get("priority"),
            "sourceLayer": it.get("sourceLayer"),
            "sourceId": it.get("sourceId"),
            "orderedRisk": bool(it.get("orderedRisk")),
        })
    return {
        "schemaVersion": 1,
        "updatedAt": (queue_payload or {}).get("updatedAt") or datetime.date.today().isoformat(),
        "summary": summary,
        "items": active_proposal_items,
    }


def _recompute_queue_summary(items):
    counts = collections.Counter(it.get("status") for it in items)
    ordered_risk_open = sum(
        1 for it in items
        if it.get("status") in ("open", "in_review") and it.get("orderedRisk")
    )
    return {
        "total": len(items),
        "open": counts.get("open", 0),
        "in_review": counts.get("in_review", 0),
        "resolved": counts.get("resolved", 0),
        "dismissed": counts.get("dismissed", 0),
        "orderedRiskOpen": ordered_risk_open,
    }


def migrate_review_queue(existing_queue):
    """Idempotently migrate a review queue to schemaVersion=2 (versioned queueId + sourceHash)."""
    base_queue = existing_queue if isinstance(existing_queue, dict) else {}
    existing_items = base_queue.get("items") if isinstance(base_queue.get("items"), list) else []
    migrated_items = []
    for it in existing_items:
        if not isinstance(it, dict) or not it.get("queueId"):
            continue
        item = dict(it)
        old_qid = item["queueId"]
        sh = item.get("sourceHash")
        if isinstance(sh, str) and SOURCE_HASH_RE.match(sh) and old_qid.endswith(f":{sh}"):
            migrated_items.append(item)
            continue
        m = TRAILING_HASH_RE.search(old_qid)
        if m and (not sh):
            item["sourceHash"] = m.group(1)
            migrated_items.append(item)
            continue
        legacy_hash = hashlib.sha256(
            f"legacy|{old_qid}|{item.get('detectedAt') or ''}|{item.get('sourceDiff') or ''}".encode("utf-8")
        ).hexdigest()[:8]
        base_qid = _base_queue_id(old_qid)
        item["migratedFromQueueId"] = old_qid
        item["sourceHash"] = legacy_hash
        item["queueId"] = f"{base_qid}:{legacy_hash}"
        migrated_items.append(item)

    return {
        "schemaVersion": 2,
        "updatedAt": base_queue.get("updatedAt") or datetime.date.today().isoformat(),
        "statuses": sorted(REVIEW_QUEUE_STATUSES),
        "priorities": sorted(REVIEW_QUEUE_PRIORITIES),
        "description": base_queue.get("description") or (
            "原典更新（計画・予算・入札・議会）により再確認が必要になった営業仮説の見直しキュー。"
            "scripts/analyze_impact.py --write-queue が原典ハッシュ付きqueueIdで冪等に起票し、"
            "人が仮説判断・更新完了後に resolved / dismissed へ変更する。原典が再更新された場合は新ハッシュで再起票する。"
        ),
        "summary": _recompute_queue_summary(migrated_items),
        "items": migrated_items,
    }


def merge_review_queue(existing_queue, report, base_label, target_label, today_str):
    migrated = migrate_review_queue(existing_queue)
    by_qid = {}
    active_by_base = {}
    for it in migrated["items"]:
        qid = it["queueId"]
        by_qid[qid] = dict(it)
        if it.get("status") in ("open", "in_review"):
            active_by_base[_base_queue_id(qid)] = qid

    for entry in report["directImpacts"] + report["candidateImpacts"]:
        qid = entry["queueId"]
        base_qid = _base_queue_id(qid)
        sh = entry.get("sourceHash")
        if not sh:
            m = TRAILING_HASH_RE.search(qid)
            sh = m.group(1) if m else _source_hash(entry)
            if not qid.endswith(f":{sh}"):
                qid = f"{qid}:{sh}"
                base_qid = _base_queue_id(qid)

        if qid in by_qid:
            # Same sourceHash already queued: preserve resolved/dismissed (idempotent)
            prev = by_qid[qid]
            if prev.get("status") in ("resolved", "dismissed"):
                continue
            prev["priority"] = entry["priority"]
            prev["orderedRisk"] = bool(entry.get("orderedRisk"))
            prev["reason"] = entry["reason"]
            prev["checkFields"] = entry["checkFields"]
            prev["sourceHash"] = sh
            prev["lastSeenAt"] = today_str
            if entry.get("productMatches"):
                prev["productMatches"] = entry["productMatches"]
            by_qid[qid] = prev
        elif base_qid in active_by_base:
            # An open/in_review item for the same target exists with an older hash: roll it forward
            old_qid = active_by_base[base_qid]
            prev = by_qid.pop(old_qid)
            prev["queueId"] = qid
            prev["sourceHash"] = sh
            prev["priority"] = entry["priority"]
            prev["orderedRisk"] = bool(entry.get("orderedRisk"))
            prev["reason"] = entry["reason"]
            prev["checkFields"] = entry["checkFields"]
            prev["sourceDiff"] = f"{base_label} -> {target_label}"
            prev["lastSeenAt"] = today_str
            if entry.get("productMatches"):
                prev["productMatches"] = entry["productMatches"]
            by_qid[qid] = prev
            active_by_base[base_qid] = qid
        else:
            # First sighting, or source updated after prior version was resolved/dismissed -> reopen as new item
            new_item = {
                "queueId": qid,
                "sourceHash": sh,
                "status": "open",
                "priority": entry["priority"],
                "kind": entry["kind"],
                "proposalId": entry["proposalId"],
                "cityId": entry["cityId"],
                "sourceLayer": entry["sourceLayer"],
                "sourceId": entry["sourceId"],
                "trigger": entry["trigger"],
                "orderedRisk": bool(entry.get("orderedRisk")),
                "reason": entry["reason"],
                "checkFields": entry["checkFields"],
                "sourceDiff": f"{base_label} -> {target_label}",
                "detectedAt": today_str,
                "lastSeenAt": today_str,
                "resolvedAt": None,
                "resolutionNote": "",
            }
            if entry.get("productMatches"):
                new_item["productMatches"] = entry["productMatches"]
            by_qid[qid] = new_item
            active_by_base[base_qid] = qid

    merged_items = sorted(
        by_qid.values(),
        key=lambda x: (
            0 if x.get("status") in ("open", "in_review") else 1,
            0 if x.get("orderedRisk") else 1,
            {"high": 0, "medium": 1, "low": 2}.get(x.get("priority"), 9),
            x.get("proposalId") or "",
            x.get("queueId") or "",
        ),
    )
    return {
        "schemaVersion": 2,
        "updatedAt": today_str,
        "statuses": sorted(REVIEW_QUEUE_STATUSES),
        "priorities": sorted(REVIEW_QUEUE_PRIORITIES),
        "description": migrated["description"],
        "summary": _recompute_queue_summary(merged_items),
        "items": merged_items,
    }


def render_markdown(report, base_label, target_label):
    sc = report["sourceChanges"]
    sm = report["summary"]
    emb = report["embeddedScan"]
    lines = [
        "# 原典更新 影響分析レポート",
        "",
        f"- 比較元: `{base_label}`",
        f"- 比較先: `{target_label}`",
        f"- 基準日: `{report['generatedAt']}`",
        "",
        "## サマリー",
        "",
        "| 指標 | 件数 |",
        "|---|---:|",
        f"| 直接影響仮説 | {sm['directCount']} |",
        f"| 候補影響仮説 | {sm['candidateCount']} |",
        f"| 既発注化要注意 (`orderedRisk`) | {sm['orderedRiskCount']} |",
        f"| 本文埋め込み管理番号不整合 | {sm['controlIssueCount']} |",
        f"| 本文埋め込み金額ドリフト候補 | {sm['amountDriftCount']} |",
        f"| `sourceSnapshot` ハッシュ乖離 | {sm.get('snapshotDriftCount', 0)} |",
        "",
        "### 原典レイヤー差分件数",
        f"- `bids`: 追加 {sc['bids']['added']} / 変更 {sc['bids']['modified']} / 削除 {sc['bids']['removed']}",
        f"- `budgets`: 更新市 {sc['budgets']['modified_cities']} / 明細追加 {sc['budgets']['added_items']} / 明細変更 {sc['budgets']['modified_items']} / 明細削除 {sc['budgets']['removed_items']}",
        f"- `plans`: セクション変更 {sc['plans']['modified_sections']}",
        f"- `council`: 追加 {sc['council']['added']} / `confirmed`昇格 {sc['council']['promoted_confirmed']} / 変更 {sc['council']['modified']} / 削除 {sc['council']['removed']}",
        "",
        "## 直接影響仮説",
        "",
    ]
    if not report["directImpacts"]:
        lines.append("- なし")
    else:
        for d in report["directImpacts"]:
            flag = " **[既発注化要注意]**" if d.get("orderedRisk") else ""
            lines.append(
                f"- `{d['proposalId']}` ({d['cityId']}, `{d['priority']}`, `{d['sourceLayer']}:{d['sourceId']}`){flag}: "
                f"{d['reason']} / 要確認: `{', '.join(d['checkFields'][:6])}`"
            )
    lines.extend(["", "## 新規原典の候補影響仮説", ""])
    if not report["candidateImpacts"]:
        lines.append("- なし")
    else:
        for c in report["candidateImpacts"]:
            flag = " **[既発注化要注意]**" if c.get("orderedRisk") else ""
            target_label_str = f"`{c['proposalId']}`" if c.get("proposalId") else f"(新規候補:{c['cityId']})"
            pk_info = f" / 商材: {_format_pk_summary(c['productMatches'])}" if c.get("productMatches") else ""
            lines.append(
                f"- {target_label_str} ({c['cityId']}, score={c['score']}, `{c['sourceLayer']}:{c['sourceId']}`){flag}{pk_info}: "
                f"{c['reason']}"
            )
    lines.extend(["", "## 本文埋め込み走査 (`embeddedScan`)", ""])
    lines.append(
        f"- 走査管理番号: {emb['totalControlNosScanned']}件（不整合 {len(emb['controlIssues'])}件）"
    )
    lines.append(
        f"- 走査金額表現: {emb['totalAmountsScanned']}件（ドリフト候補 {len(emb['amountDrifts'])}件）"
    )
    for dr in emb["amountDrifts"]:
        lines.append(f"  - `{dr['proposalId']}`: `{dr['rawAmount']}` — {dr['reason']}")
    snap_drifts = report.get("snapshotDrifts") or []
    lines.extend(["", "## `sourceSnapshot` ドリフト", ""])
    if not snap_drifts:
        lines.append("- なし")
    else:
        for sd in snap_drifts[:50]:
            lines.append(
                f"- `{sd['proposalId']}` `{sd['layer']}:{sd['sourceId']}` "
                f"({sd['issue']}: `{sd.get('storedHash')}` -> `{sd.get('currentHash')}`)"
            )
    lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Analyze source updates and extract impacted proposals.")
    parser.add_argument("--base", default="HEAD", help="Base git ref (default: HEAD)")
    parser.add_argument("--target", default="WORKTREE", help="Target git ref or WORKTREE (default: WORKTREE)")
    parser.add_argument("--before-dir", help="Before snapshot directory (overrides --base)")
    parser.add_argument("--after-dir", help="After snapshot directory (overrides --target)")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    parser.add_argument("--output", help="Write report output to file instead of stdout")
    parser.add_argument(
        "--write-queue", nargs="?", const=str(DEFAULT_REVIEW_QUEUE_REL), default=None,
        help="Merge detected review items into queue JSON (default: state/proposal-review-queue.json)",
    )
    parser.add_argument(
        "--write-summary", nargs="?", const=str(DEFAULT_REVIEW_SUMMARY_REL), default=None,
        help="Write lightweight frontend review summary JSON (auto-written alongside --write-queue)",
    )
    parser.add_argument(
        "--since-open-date",
        help="Lower bound ISO date (YYYY-MM-DD) or 'all' for candidate bid screening (overrides --bid-window-days)",
    )
    parser.add_argument(
        "--bid-window-days", type=int, default=DEFAULT_BID_WINDOW_DAYS,
        help=f"Rolling openDate window in days for candidate bid screening (default: {DEFAULT_BID_WINDOW_DAYS}, 0=unlimited)",
    )
    parser.add_argument(
        "--include-unverified-bids", action="store_true",
        help="Include UNVERIFIED bids as low-priority non-orderedRisk candidates (excluded by default)",
    )
    parser.add_argument("--today", default=datetime.date.today().isoformat())
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if bool(args.before_dir) != bool(args.after_dir):
        print("--before-dir and --after-dir must be specified together", file=sys.stderr)
        return 2

    if args.before_dir:
        before = load_snapshot_from_dir(args.before_dir)
        after = load_snapshot_from_dir(args.after_dir)
        base_label = args.before_dir
        target_label = args.after_dir
        queue_root = pathlib.Path(args.after_dir)
    else:
        before = load_snapshot_from_git(args.base, ROOT)
        if args.target.upper() == "WORKTREE":
            after = load_snapshot_from_dir(ROOT)
            target_label = "WORKTREE"
        else:
            after = load_snapshot_from_git(args.target, ROOT)
            target_label = args.target
        base_label = args.base
        queue_root = ROOT

    report = analyze_impact(
        before,
        after,
        today=args.today,
        since_open_date=args.since_open_date,
        bid_window_days=args.bid_window_days,
        include_unverified_bids=args.include_unverified_bids,
    )

    if args.write_queue:
        q_arg = pathlib.Path(args.write_queue)
        q_path = q_arg if q_arg.is_absolute() else (queue_root / q_arg)
        existing = _read_json_if_exists(q_path)
        merged = merge_review_queue(existing, report, base_label, target_label, args.today)
        atomic_write_json(q_path, merged, indent=1)
        summary_target = args.write_summary
        if summary_target is None:
            summary_path = q_path.parent / DEFAULT_REVIEW_SUMMARY_REL.name
        else:
            s_arg = pathlib.Path(summary_target)
            summary_path = s_arg if s_arg.is_absolute() else (queue_root / s_arg)
        atomic_write_json(summary_path, build_review_queue_summary(merged), indent=1)
    elif args.write_summary:
        q_path = queue_root / DEFAULT_REVIEW_QUEUE_REL
        existing = migrate_review_queue(_read_json_if_exists(q_path))
        s_arg = pathlib.Path(args.write_summary)
        summary_path = s_arg if s_arg.is_absolute() else (queue_root / s_arg)
        atomic_write_json(summary_path, build_review_queue_summary(existing), indent=1)

    out_text = (
        json.dumps(report, ensure_ascii=False, indent=2) + "\n"
        if args.format == "json"
        else render_markdown(report, base_label, target_label)
    )
    if args.output:
        atomic_write_text(args.output, out_text, encoding="utf-8")
    else:
        sys.stdout.write(out_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
