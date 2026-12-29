#!/usr/bin/env python3
"""Validate every public data layer against the manifest and baseline.

Fails (exit 1) when counts disagree, council ids duplicate, a layer item
has a missing or invalid http/https URL, a status is outside the enum,
an internal field has leaked into the public council files, proposal
evidenceRefs point to missing/unverified targets, proposal 30s summary /
confidence / lastVerifiedAt fields are invalid, ledger attempt-tracking
fields are malformed, or counts / confirmed counts decrease relative to
the validation baseline (state/validation-baseline.json or manifest).

Emits non-fatal warnings when proposals.updatedAt lags behind bids.updatedAt
or behind a referenced bid's openDate.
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
from build_council_data import INDEX_FIELDS, PUBLIC_FIELDS, STATUSES  # noqa: E402

EVIDENCE_KEYS = ("bids", "councils", "plans", "budgets")
VALID_PLAN_KEYS = ("comprehensivePlan", "dxPlan", "mayorPolicy", "masterPlanPeriods")
BLOCKED_BID_VERIFICATION_STATUSES = {
    "NOT_FOUND_DELETE_RECOMMENDED",
    "SIMILAR_ONLY_HOLD",
}
VALID_CONFIDENCE_LEVELS = {"高", "中", "低"}
FORBIDDEN_VISIBLE_TOKENS = ("旧記載", "削除推奨", "既発注除外", "【2026-12-28判断】", "12/20新規")
FORBIDDEN_LEGACY_NOTE_TOKENS = (
    "PublicBrief", "旧記載", "削除推奨", "旧開札日", "旧レコード",
    "384210", "381055", "380112", "375201", "310421",
    "要判断枠", "2026-12-20新規追加",
)
VALID_BID_AMOUNT_BASES = {"total", "monthly", "unit", "unknown"}
FORBIDDEN_BID_URL_TOKENS = ("KK402ShowAction", "KF000ShowAction")
LEDGER_STATES_NEEDING_NEXT_CHECK = {"pending_publication", "partial", "fetch_error"}
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
BID_CONTROL_NO_RE = re.compile(
    r"(?:契第\d+-\d+号|市HP-\d{8}-[A-Za-z0-9]+|(?<![0-9,\.\-])20\d{9}(?![0-9,\.\-])|(?<![0-9,\.\-])\d{6}(?![0-9,\.\-円千万億㎡％%件人名年]))"
)
REVIEW_QUEUE_STATUSES = {"open", "in_review", "resolved", "dismissed"}
REVIEW_QUEUE_PRIORITIES = {"high", "medium", "low"}
DEFAULT_BASELINE_REL = pathlib.Path("state") / "validation-baseline.json"
DEFAULT_REVIEW_QUEUE_REL = pathlib.Path("state") / "proposal-review-queue.json"
DEFAULT_PRODUCT_KEYWORDS_REL = pathlib.Path("config") / "product-keywords.json"
VALID_PRODUCT_PRIORITIES = {"重点", "通常", "対象外"}
VALID_PRODUCT_CATEGORIES = {
    "都市計画・まちづくり",
    "道路・交通",
    "上下水道",
    "固定資産・地籍",
    "農業・森林",
    "河川・砂防",
    "防災",
    "GIS・情報システム",
    "公共施設・資産",
    "その他",
}
OVERLY_GENERIC_KEYWORDS = {
    "測量", "調査", "設計", "計画", "点検", "整備", "更新", "作成", "導入", "保守", "運用",
    "支援", "検討", "評価", "解析", "管理", "システム", "データ", "台帳", "地図", "電子化",
    "公開", "提供", "活用", "委託", "業務", "施設", "基礎調査", "維持管理", "基本構想",
    "情報システム", "gis",
}


def normalize_keyword_text(text):
    """Normalize text with NFKC, trim, and lowercase for keyword matching."""
    return unicodedata.normalize("NFKC", str(text or "")).strip().lower()


def match_product_keywords(title, items, include_excluded=False):
    """Match a bid title against product-keyword ledger items.

    Returns a list of dicts containing matched item metadata and keywords.
    Items with priority == '対象外' are skipped unless include_excluded=True.
    """
    norm_title = normalize_keyword_text(title)
    if not norm_title:
        return []
    matches = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        priority = item.get("priority")
        if not include_excluded and priority == "対象外":
            continue
        matched_kws = []
        for kw in item.get("keywords") or []:
            if not isinstance(kw, str):
                continue
            nkw = normalize_keyword_text(kw)
            if nkw and nkw in norm_title:
                matched_kws.append(kw)
        if matched_kws:
            matches.append({
                "id": item.get("id"),
                "name": item.get("name"),
                "categories": list(item.get("categories") or []),
                "officialListed": bool(item.get("officialListed")),
                "priority": priority,
                "matchedKeywords": matched_kws,
            })
    return matches


def extract_proposal_visible_text(prop):
    """Return joined visible prose fields of a proposal (excludes internalNote)."""
    pb = prop.get("policyBasis") if isinstance(prop.get("policyBasis"), dict) else {}
    wn = prop.get("whyNow") if isinstance(prop.get("whyNow"), dict) else {}
    conf = prop.get("confidence") if isinstance(prop.get("confidence"), dict) else {}
    parts = [
        str(prop.get("title") or ""),
        str(pb.get("policySummary") or ""),
        str(pb.get("connectionNote") or ""),
        str(wn.get("planDx") or ""),
        str(wn.get("budgetBid") or ""),
        str(prop.get("summary30") or ""),
        str(conf.get("reason") or ""),
    ]
    for list_key in ("unknowns", "keywords"):
        val = prop.get(list_key)
        if isinstance(val, list):
            parts.extend(str(x) for x in val if isinstance(x, str))
    check_qs = prop.get("checkQuestions")
    if isinstance(check_qs, list):
        for q in check_qs:
            if isinstance(q, dict) and isinstance(q.get("text"), str):
                parts.append(q["text"])
            elif isinstance(q, str):
                parts.append(q)
    return "\n".join(parts)


def extract_bid_control_nos(text):
    """Extract candidate bid control numbers embedded in visible text."""
    return sorted(set(BID_CONTROL_NO_RE.findall(text or "")))


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def is_valid_http_url(url):
    if not isinstance(url, str):
        return False
    trimmed = url.strip()
    if not trimmed or trimmed != url or any(ch.isspace() for ch in trimmed):
        return False
    try:
        parsed = urlparse(trimmed)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    if not parsed.netloc or "." not in parsed.netloc:
        return False
    return True


def is_same_top_url(url, top_url):
    if not is_valid_http_url(url) or not is_valid_http_url(top_url):
        return False
    p1 = urlparse(url)
    p2 = urlparse(top_url)
    return (
        p1.scheme.lower() == p2.scheme.lower()
        and p1.netloc.lower() == p2.netloc.lower()
        and p1.path.rstrip("/") == p2.path.rstrip("/")
        and not p1.query
    )


def parse_iso_date(val):
    if not isinstance(val, str) or not ISO_DATE_RE.match(val.strip()):
        return None
    try:
        return datetime.date.fromisoformat(val.strip())
    except ValueError:
        return None


def is_bid_flagged_unverified(bid):
    if not isinstance(bid, dict):
        return True
    if bid.get("deletionRecommended") is True:
        return True
    if bid.get("verificationStatus") in BLOCKED_BID_VERIFICATION_STATUSES:
        return True
    if bid.get("dataQualityFlag"):
        return True
    return False


def _check_sources_urls(sources, ctx, errors):
    if not isinstance(sources, list):
        return
    for idx, src in enumerate(sources):
        if isinstance(src, dict) and src.get("url"):
            if not is_valid_http_url(src.get("url")):
                errors.append(f"{ctx}.sources[{idx}]: invalid http/https URL {src.get('url')!r}")


def _extract_baseline_metrics(data):
    """Extract comparable counts from either validation-baseline.json or manifest.json."""
    layers = data.get("layers") or {}
    layer_counts = {}
    for name in ("plans", "budgets", "bids", "proposals", "council"):
        val = layers.get(name)
        if isinstance(val, int) and not isinstance(val, bool):
            layer_counts[name] = val
        elif isinstance(val, dict) and isinstance(val.get("count"), int):
            layer_counts[name] = val["count"]

    council_sec = data.get("council") or {}
    manifest_council = layers.get("council") if isinstance(layers.get("council"), dict) else {}

    confirmed = None
    if isinstance(council_sec.get("confirmed"), int) and not isinstance(council_sec.get("confirmed"), bool):
        confirmed = council_sec["confirmed"]
    elif isinstance((manifest_council.get("byStatus") or {}).get("confirmed"), int):
        confirmed = manifest_council["byStatus"]["confirmed"]

    by_city = {}
    raw_by_city = council_sec.get("byCity") if isinstance(council_sec.get("byCity"), dict) else manifest_council.get("byCity")
    if isinstance(raw_by_city, dict):
        for city_id, cnt in raw_by_city.items():
            if isinstance(cnt, int) and not isinstance(cnt, bool):
                by_city[city_id] = cnt

    return {
        "layers": layer_counts,
        "confirmed": confirmed,
        "byCity": by_city,
    }


def _validate_ledger(ledger_path, errors):
    ledger = load(ledger_path)
    cells = ledger.get("cells")
    if not isinstance(cells, list):
        errors.append("ledger: cells must be a list")
        return
    valid_states = set(ledger.get("states") or [])
    for idx, cell in enumerate(cells):
        ctx = f"ledger.cells[{idx}]({cell.get('cityId')}/{cell.get('sessionKey')})"
        if not isinstance(cell, dict):
            errors.append(f"{ctx}: must be an object")
            continue
        state = cell.get("state")
        if valid_states and state not in valid_states:
            errors.append(f"{ctx}: invalid state {state!r}")

        pop = cell.get("populationCount")
        if pop is not None and (isinstance(pop, bool) or not isinstance(pop, int) or pop < 0):
            errors.append(f"{ctx}: populationCount must be null or non-negative int, got {pop!r}")

        fetched = cell.get("fetchedCount")
        if isinstance(fetched, bool) or not isinstance(fetched, int) or fetched < 0:
            errors.append(f"{ctx}: fetchedCount must be non-negative int, got {fetched!r}")

        attempts = cell.get("attempts")
        if isinstance(attempts, bool) or not isinstance(attempts, int) or attempts < 0:
            errors.append(f"{ctx}: attempts must be non-negative int, got {attempts!r}")

        next_check = cell.get("nextCheckAt")
        if next_check is not None and not parse_iso_date(next_check):
            errors.append(f"{ctx}: nextCheckAt must be null or ISO date, got {next_check!r}")
        if state in LEDGER_STATES_NEEDING_NEXT_CHECK and not next_check:
            errors.append(f"{ctx}: state={state!r} requires nextCheckAt")

        fetch_error = cell.get("fetchError")
        if fetch_error is not None:
            if not isinstance(fetch_error, dict):
                errors.append(f"{ctx}: fetchError must be null or object")
            else:
                if not parse_iso_date(fetch_error.get("occurredAt")):
                    errors.append(f"{ctx}: fetchError.occurredAt must be ISO date")
                if not isinstance(fetch_error.get("message"), str) or not fetch_error.get("message").strip():
                    errors.append(f"{ctx}: fetchError.message must be non-empty string")
                if fetch_error.get("url") is not None and not is_valid_http_url(fetch_error.get("url")):
                    errors.append(f"{ctx}: fetchError.url invalid http/https URL {fetch_error.get('url')!r}")
        if state == "fetch_error" and not isinstance(fetch_error, dict):
            errors.append(f"{ctx}: state='fetch_error' requires fetchError object")


def _validate_review_queue(queue_path, proposals_by_id, errors):
    queue = load(queue_path)
    if queue.get("schemaVersion") != 1:
        errors.append(f"review_queue: schemaVersion must be 1, got {queue.get('schemaVersion')!r}")
    items = queue.get("items")
    if not isinstance(items, list):
        errors.append("review_queue: items must be a list")
        return
    valid_statuses = set(queue.get("statuses") or REVIEW_QUEUE_STATUSES)
    valid_priorities = set(queue.get("priorities") or REVIEW_QUEUE_PRIORITIES)
    seen_ids = set()
    for idx, item in enumerate(items):
        ctx = f"review_queue.items[{idx}]"
        if not isinstance(item, dict):
            errors.append(f"{ctx}: must be an object")
            continue
        qid = item.get("queueId")
        if not isinstance(qid, str) or not qid.strip():
            errors.append(f"{ctx}: missing or invalid queueId {qid!r}")
        elif qid in seen_ids:
            errors.append(f"{ctx}: duplicate queueId {qid!r}")
        else:
            seen_ids.add(qid)
        status = item.get("status")
        if status not in valid_statuses:
            errors.append(f"{ctx}: invalid status {status!r}")
        priority = item.get("priority")
        if priority is not None and priority not in valid_priorities:
            errors.append(f"{ctx}: invalid priority {priority!r}")
        pid = item.get("proposalId")
        if not isinstance(pid, str) or not pid.strip():
            errors.append(f"{ctx}: proposalId must be a non-empty string, got {pid!r}")
        elif proposals_by_id and pid not in proposals_by_id:
            errors.append(f"{ctx}: proposalId {pid!r} not found in proposals.json")


def _validate_product_keywords(pk_path, errors):
    data = load(pk_path)
    if not isinstance(data, dict):
        errors.append("product_keywords: root must be an object")
        return 0
    if data.get("schemaVersion") != 1:
        errors.append(f"product_keywords: schemaVersion must be 1, got {data.get('schemaVersion')!r}")
    if not parse_iso_date(data.get("updatedAt")):
        errors.append(f"product_keywords: updatedAt must be a valid ISO date, got {data.get('updatedAt')!r}")
    top_source = data.get("source")
    if not isinstance(top_source, dict):
        errors.append("product_keywords: source must be an object")
    else:
        for req_k in ("name", "permission"):
            val = top_source.get(req_k)
            if not isinstance(val, str) or not val.strip():
                errors.append(f"product_keywords: source.{req_k} must be a non-empty string")
        if not parse_iso_date(top_source.get("retrievedAt")):
            errors.append(f"product_keywords: source.retrievedAt must be a valid ISO date, got {top_source.get('retrievedAt')!r}")

    top_cats = data.get("categories")
    if not isinstance(top_cats, list) or not top_cats:
        errors.append("product_keywords: categories must be a non-empty list")
    else:
        seen_top_cats = set()
        for cat in top_cats:
            if not isinstance(cat, str) or cat not in VALID_PRODUCT_CATEGORIES:
                errors.append(f"product_keywords: invalid top-level category {cat!r}")
            elif cat in seen_top_cats:
                errors.append(f"product_keywords: duplicate top-level category {cat!r}")
            else:
                seen_top_cats.add(cat)
        if seen_top_cats != VALID_PRODUCT_CATEGORIES:
            missing_cats = sorted(VALID_PRODUCT_CATEGORIES - seen_top_cats)
            if missing_cats:
                errors.append(f"product_keywords: categories missing {missing_cats!r}")

    items = data.get("items")
    if not isinstance(items, list) or not items:
        errors.append("product_keywords: items must be a non-empty list")
        return 0

    declared_count = data.get("count")
    if isinstance(declared_count, bool) or not isinstance(declared_count, int) or declared_count != len(items):
        errors.append(f"product_keywords: count ({declared_count!r}) != actual ({len(items)})")

    if isinstance(top_source, dict):
        u_items = top_source.get("uniqueItems")
        if u_items is not None and (isinstance(u_items, bool) or u_items != len(items)):
            errors.append(f"product_keywords: source.uniqueItems ({u_items!r}) != actual ({len(items)})")

    seen_ids = set()
    seen_names = set()

    for idx, item in enumerate(items):
        ctx = f"product_keywords.items[{idx}]"
        if not isinstance(item, dict):
            errors.append(f"{ctx}: must be an object")
            continue
        item_id = item.get("id")
        if not isinstance(item_id, str) or not item_id.strip() or item_id != item_id.strip():
            errors.append(f"{ctx}: invalid or missing id {item_id!r}")
        elif item_id in seen_ids:
            errors.append(f"{ctx}: duplicate id {item_id!r}")
        else:
            seen_ids.add(item_id)

        name = item.get("name")
        if not isinstance(name, str) or not name.strip() or name != name.strip():
            errors.append(f"{ctx}: invalid or missing name {name!r}")
        elif name in seen_names:
            errors.append(f"{ctx}: duplicate name {name!r}")
        else:
            seen_names.add(name)

        cats = item.get("categories")
        if not isinstance(cats, list) or not cats:
            errors.append(f"{ctx}: categories must be a non-empty list")
        else:
            seen_cats = set()
            for cat in cats:
                if not isinstance(cat, str) or cat not in VALID_PRODUCT_CATEGORIES:
                    errors.append(f"{ctx}: invalid category {cat!r}")
                elif cat in seen_cats:
                    errors.append(f"{ctx}: duplicate category {cat!r}")
                else:
                    seen_cats.add(cat)

        official = item.get("officialListed")
        if not isinstance(official, bool):
            errors.append(f"{ctx}: officialListed must be boolean, got {official!r}")

        kws = item.get("keywords")
        if not isinstance(kws, list) or not kws:
            errors.append(f"{ctx}: keywords must be a non-empty list")
        else:
            seen_kws = set()
            for kw in kws:
                if not isinstance(kw, str) or len(kw.strip()) < 2:
                    errors.append(f"{ctx}: keyword must be a string with at least 2 chars, got {kw!r}")
                    continue
                nkw = normalize_keyword_text(kw)
                if nkw in OVERLY_GENERIC_KEYWORDS:
                    errors.append(f"{ctx}: overly generic keyword forbidden {kw!r}")
                elif nkw in seen_kws:
                    errors.append(f"{ctx}: duplicate keyword {kw!r}")
                else:
                    seen_kws.add(nkw)

        priority = item.get("priority")
        if priority not in VALID_PRODUCT_PRIORITIES:
            errors.append(
                f"{ctx}: priority must be one of {sorted(VALID_PRODUCT_PRIORITIES)}, got {priority!r}"
            )

        src = item.get("source")
        if not isinstance(src, dict):
            errors.append(f"{ctx}: source must be an object")
        else:
            for req_k in ("origin", "permission"):
                val = src.get(req_k)
                if not isinstance(val, str) or not val.strip():
                    errors.append(f"{ctx}: source.{req_k} must be a non-empty string")
            if not parse_iso_date(src.get("retrievedAt")):
                errors.append(f"{ctx}: source.retrievedAt must be a valid ISO date, got {src.get('retrievedAt')!r}")

    return len(items)


def _compare_baseline(current_metrics, baseline_data, errors):
    base = _extract_baseline_metrics(baseline_data)
    for name, prev_count in base["layers"].items():
        cur_count = current_metrics["layers"].get(name)
        if cur_count is not None and cur_count < prev_count:
            errors.append(
                f"baseline regression: layers.{name} decreased {prev_count} -> {cur_count} "
                "(if intentional, update state/validation-baseline.json with --update-baseline --reason)"
            )
    if base["confirmed"] is not None:
        cur_conf = current_metrics["confirmed"]
        if cur_conf is not None and cur_conf < base["confirmed"]:
            errors.append(
                f"baseline regression: council.confirmed decreased {base['confirmed']} -> {cur_conf} "
                "(if intentional, update state/validation-baseline.json with --update-baseline --reason)"
            )
    for city_id, prev_count in base["byCity"].items():
        cur_count = current_metrics["byCity"].get(city_id, 0)
        if cur_count < prev_count:
            errors.append(
                f"baseline regression: council.byCity.{city_id} decreased {prev_count} -> {cur_count} "
                "(if intentional, update state/validation-baseline.json with --update-baseline --reason)"
            )


def validate(root=ROOT, baseline_path=None, check_baseline=True):
    root = pathlib.Path(root)
    errors = []
    warnings = []

    manifest = load(root / "data" / "manifest.json")
    layers = {}
    for name in ["plans", "budgets", "bids", "proposals"]:
        data = load(root / "data" / f"{name}.json")
        layers[name] = data
        actual = len(data.get("items", []))
        declared = manifest["layers"][name]["count"]
        if actual != declared:
            errors.append(f"{name}: manifest {declared} != actual {actual}")

    index = load(root / "data" / "council" / "index.json")
    items = index["items"]
    declared = manifest["layers"]["council"]["count"]
    if len(items) != declared:
        errors.append(f"council index: manifest {declared} != actual {len(items)}")
    if index["counts"]["total"] != len(items):
        errors.append("council index counts.total mismatch")
    ids = [i["id"] for i in items]
    if len(set(ids)) != len(ids):
        errors.append("duplicate council ids in index")
    for item in items:
        extra = set(item) - set(INDEX_FIELDS)
        if extra:
            errors.append(f"index {item['id']}: non-allowlisted fields {extra}")
            break
        if item["status"] not in STATUSES:
            errors.append(f"index {item['id']}: bad status {item['status']}")
            break

    detail_total = 0
    for city in index["cities"]:
        payload = load(root / "data" / "council" / f"{city['cityId']}.json")
        detail_total += len(payload["items"])
        for item in payload["items"]:
            extra = set(item) - set(PUBLIC_FIELDS)
            if extra:
                errors.append(
                    f"{city['cityId']} {item['id']}: leaked fields {extra}")
                break
            url = item.get("officialUrl")
            if not url:
                errors.append(f"{city['cityId']} {item['id']}: no officialUrl")
                break
            if not is_valid_http_url(url):
                errors.append(
                    f"council/{city['cityId']} {item['id']}: invalid officialUrl {url!r}")
                break
            _check_sources_urls(item.get("sources"), f"council/{city['cityId']} {item['id']}", errors)
            if item.get("closed") == "withdrawn" and item.get("progressBucket") == "記載あり":
                errors.append(
                    f"council/{city['cityId']} {item['id']}: withdrawn item must not have progressBucket='記載あり'"
                )
                break
    if detail_total != len(items):
        errors.append(f"council detail total {detail_total} != index {len(items)}")

    # All-layer URL validation (plans, budgets, bids, proposals)
    plans_by_city = {}
    for p in layers["plans"].get("items", []):
        cid = p.get("cityId", "?")
        plans_by_city[cid] = p
        top_url = p.get("officialUrl")
        if not is_valid_http_url(top_url):
            errors.append(f"plans/{cid}: invalid or missing officialUrl {top_url!r}")
        for key in VALID_PLAN_KEYS:
            sub = p.get(key)
            if sub is None:
                continue
            if not isinstance(sub, dict):
                errors.append(f"plans/{cid}.{key}: must be an object")
                continue
            url_fields = ("url", "pdfUrl", "refCandidateUrl", "electionRefUrl") if key == "mayorPolicy" else ("url", "pdfUrl")
            for field in url_fields:
                if field not in sub:
                    if key in ("comprehensivePlan", "dxPlan", "mayorPolicy") and field in ("url", "pdfUrl"):
                        errors.append(f"plans/{cid}.{key}: missing required field {field!r}")
                    continue
                val = sub.get(field)
                if val is None or val == "":
                    continue
                if not is_valid_http_url(val):
                    errors.append(f"plans/{cid}.{key}.{field}: invalid http/https URL {val!r}")
                elif field in ("url", "pdfUrl") and is_same_top_url(val, top_url):
                    errors.append(f"plans/{cid}.{key}.{field}: must not substitute city top page {val!r}")
            if key in ("comprehensivePlan", "dxPlan", "mayorPolicy"):
                ret = sub.get("retrievedAt")
                if not parse_iso_date(ret):
                    errors.append(f"plans/{cid}.{key}.retrievedAt: invalid or missing ISO date {ret!r}")
                if (not sub.get("url") or not sub.get("pdfUrl")) and not str(sub.get("verificationNote") or "").strip():
                    errors.append(f"plans/{cid}.{key}: missing verificationNote when url or pdfUrl is null")
            elif sub.get("retrievedAt") is not None and not parse_iso_date(sub.get("retrievedAt")):
                errors.append(f"plans/{cid}.{key}.retrievedAt: invalid ISO date {sub.get('retrievedAt')!r}")
            _check_sources_urls(sub.get("sources"), f"plans/{cid}.{key}", errors)

    budgets_by_city = {}
    for b in layers["budgets"].get("items", []):
        cid = b.get("cityId", "?")
        budgets_by_city[cid] = b
        if b.get("officialUrl") and not is_valid_http_url(b.get("officialUrl")):
            errors.append(f"budgets/{cid}: invalid officialUrl {b.get('officialUrl')!r}")
        _check_sources_urls(b.get("sources"), f"budgets/{cid}", errors)
        b_note = str(b.get("note") or "")
        for tok in FORBIDDEN_LEGACY_NOTE_TOKENS:
            if tok in b_note:
                errors.append(f"budgets/{cid}: note contains legacy internal token {tok!r}")

    bids_by_control = {}
    for b in layers["bids"].get("items", []):
        cno = b.get("controlNo")
        if cno:
            bids_by_control[cno] = b
        b_url = b.get("officialUrl")
        if not is_valid_http_url(b_url):
            errors.append(f"bids/{cno}: invalid or missing officialUrl {b_url!r}")
        else:
            for utok in FORBIDDEN_BID_URL_TOKENS:
                if utok in b_url:
                    errors.append(f"bids/{cno}: officialUrl must not use unreachable action URL token {utok!r}")
        a_basis = b.get("amountBasis")
        if a_basis not in VALID_BID_AMOUNT_BASES:
            errors.append(
                f"bids/{cno}: amountBasis must be one of {sorted(VALID_BID_AMOUNT_BASES)}, got {a_basis!r}"
            )
        b_vn = str(b.get("verificationNote") or "")
        for tok in FORBIDDEN_LEGACY_NOTE_TOKENS:
            if tok in b_vn:
                errors.append(f"bids/{cno}: verificationNote contains legacy internal token {tok!r}")
        _check_sources_urls(b.get("sources"), f"bids/{cno}", errors)
    for idx, ex in enumerate(layers["bids"].get("exceptions", [])):
        if isinstance(ex, dict) and ex.get("sourceUrl") and not is_valid_http_url(ex.get("sourceUrl")):
            errors.append(f"bids.exceptions[{idx}]: invalid sourceUrl {ex.get('sourceUrl')!r}")

    council_by_id = {it["id"]: it for it in items}
    proposals_by_id = {p.get("id"): p for p in layers["proposals"].get("items", []) if p.get("id")}

    # Ensure no bid is linked to both an already-ordered proposal and a non-ordered proposal
    bid_to_order_flags = {}
    for prop in layers["proposals"].get("items", []):
        ordered_flag = bool(prop.get("isAlreadyOrdered") or prop.get("aiState") == "ordered_follow")
        for cno in ((prop.get("evidenceRefs") or {}).get("bids") or []):
            if isinstance(cno, str) and cno:
                bid_to_order_flags.setdefault(cno, []).append((prop.get("id"), ordered_flag))
    for cno, entries in sorted(bid_to_order_flags.items()):
        flags = {flag for _, flag in entries}
        if True in flags and False in flags:
            pids_str = ", ".join(f"{pid}(ordered={flag})" for pid, flag in entries)
            errors.append(f"bids/{cno}: linked to both ordered and non-ordered proposals: {pids_str}")

    # Budget items validation + collect reverse references (proposalId -> set of budget cityIds)
    budget_item_cities_by_proposal = {}
    for cid, b in budgets_by_city.items():
        b_items = b.get("items")
        if not isinstance(b_items, list):
            continue
        for idx, bit in enumerate(b_items):
            ctx = f"budgets/{cid}.items[{idx}]"
            if not isinstance(bit, dict):
                errors.append(f"{ctx}: must be an object")
                continue
            if bit.get("sourceUrl") and not is_valid_http_url(bit.get("sourceUrl")):
                errors.append(f"{ctx}: invalid sourceUrl {bit.get('sourceUrl')!r}")
            pids = bit.get("proposalIds")
            if pids is None:
                continue
            if not isinstance(pids, list):
                errors.append(f"{ctx}: proposalIds must be a list")
                continue
            for pid in pids:
                if not isinstance(pid, str) or not pid.strip():
                    errors.append(f"{ctx}: invalid proposalId {pid!r}")
                    continue
                target_prop = proposals_by_id.get(pid)
                if not target_prop:
                    errors.append(f"{ctx}: proposalIds references missing proposal {pid!r}")
                    continue
                if target_prop.get("cityId") != cid:
                    errors.append(
                        f"{ctx}: proposalIds {pid!r} cityId={target_prop.get('cityId')!r} != {cid!r}"
                    )
                budget_item_cities_by_proposal.setdefault(pid, set()).add(cid)

    # Proposals URL + evidenceRefs referential integrity + date skew warning
    proposals_updated_raw = layers["proposals"].get("updatedAt")
    bids_updated_raw = layers["bids"].get("updatedAt")
    budgets_updated_raw = layers["budgets"].get("updatedAt")
    plans_updated_raw = layers["plans"].get("updatedAt")
    council_updated_raw = index.get("updatedAt")

    proposals_updated = parse_iso_date(proposals_updated_raw)
    bids_updated = parse_iso_date(bids_updated_raw)
    budgets_updated = parse_iso_date(budgets_updated_raw)
    plans_updated = parse_iso_date(plans_updated_raw)
    council_updated = parse_iso_date(council_updated_raw)

    if proposals_updated and bids_updated and proposals_updated < bids_updated:
        warnings.append(
            f"proposals.updatedAt ({proposals_updated_raw}) < bids.updatedAt ({bids_updated_raw}): "
            "仮説データが最新入札より古い可能性があります"
        )

    seen_check_q_ids = set()
    for prop in layers["proposals"].get("items", []):
        pid = prop.get("id", "?")
        pcity = prop.get("cityId")
        if not is_valid_http_url(prop.get("officialUrl")):
            errors.append(f"proposals/{pid}: invalid or missing officialUrl {prop.get('officialUrl')!r}")
        _check_sources_urls(prop.get("sources"), f"proposals/{pid}", errors)

        check_qs = prop.get("checkQuestions")
        if not isinstance(check_qs, list):
            errors.append(f"proposals/{pid}: checkQuestions must be a list")
        else:
            seen_prop_q_ids = set()
            for q_idx, q_item in enumerate(check_qs):
                q_ctx = f"proposals/{pid}.checkQuestions[{q_idx}]"
                if not isinstance(q_item, dict):
                    errors.append(f"{q_ctx}: must be an object with id and text")
                    continue
                q_id = q_item.get("id")
                q_text = q_item.get("text")
                if not isinstance(q_id, str) or not q_id.strip() or q_id != q_id.strip() or any(ch.isspace() for ch in q_id):
                    errors.append(f"{q_ctx}: invalid or missing id {q_id!r}")
                elif q_id in seen_prop_q_ids:
                    errors.append(f"{q_ctx}: duplicate id {q_id!r} in proposal")
                elif q_id in seen_check_q_ids:
                    errors.append(f"{q_ctx}: duplicate id {q_id!r} across proposals")
                else:
                    seen_prop_q_ids.add(q_id)
                    seen_check_q_ids.add(q_id)
                if not isinstance(q_text, str) or not q_text.strip():
                    errors.append(f"{q_ctx}: text must be a non-empty string")
                else:
                    for tok in FORBIDDEN_VISIBLE_TOKENS:
                        if tok in q_text:
                            errors.append(f"{q_ctx}: text contains forbidden internal token {tok!r}")

        summary30 = prop.get("summary30")
        if not isinstance(summary30, str) or len(summary30.strip()) < 20:
            errors.append(f"proposals/{pid}: summary30 must be a string with at least 20 chars")
        else:
            for tok in FORBIDDEN_VISIBLE_TOKENS:
                if tok in summary30:
                    errors.append(f"proposals/{pid}: summary30 contains forbidden internal token {tok!r}")

        confidence = prop.get("confidence")
        if not isinstance(confidence, dict):
            errors.append(f"proposals/{pid}: confidence must be an object with level and reason")
        else:
            c_level = confidence.get("level")
            c_reason = confidence.get("reason")
            if c_level not in VALID_CONFIDENCE_LEVELS:
                errors.append(
                    f"proposals/{pid}: confidence.level must be one of {sorted(VALID_CONFIDENCE_LEVELS)}, got {c_level!r}"
                )
            if not isinstance(c_reason, str) or not c_reason.strip():
                errors.append(f"proposals/{pid}: confidence.reason must be a non-empty string")
            else:
                for tok in FORBIDDEN_VISIBLE_TOKENS:
                    if tok in c_reason:
                        errors.append(f"proposals/{pid}: confidence.reason contains forbidden internal token {tok!r}")

        p_inote = str(prop.get("internalNote") or "")
        for tok in FORBIDDEN_LEGACY_NOTE_TOKENS:
            if tok in p_inote:
                errors.append(f"proposals/{pid}: internalNote contains legacy internal token {tok!r}")

        last_verified = prop.get("lastVerifiedAt")
        lv_date = parse_iso_date(last_verified)
        if not lv_date:
            errors.append(f"proposals/{pid}: lastVerifiedAt must be a valid ISO date, got {last_verified!r}")

        # policyBasis.status must match plans[cityId].mayorPolicy.status
        pb = prop.get("policyBasis")
        plan_city_obj = plans_by_city.get(pcity)
        mp_status = ((plan_city_obj or {}).get("mayorPolicy") or {}).get("status")
        pb_status = pb.get("status") if isinstance(pb, dict) else None
        if not isinstance(pb, dict) or not pb_status:
            errors.append(f"proposals/{pid}: policyBasis.status must be a non-empty string")
        elif mp_status and pb_status != mp_status:
            errors.append(
                f"proposals/{pid}: policyBasis.status ({pb_status!r}) != "
                f"plans/{pcity}.mayorPolicy.status ({mp_status!r})"
            )

        refs = prop.get("evidenceRefs")
        if not isinstance(refs, dict):
            errors.append(f"proposals/{pid}: missing or non-object evidenceRefs")
            continue

        for k in EVIDENCE_KEYS:
            if k not in refs or not isinstance(refs[k], list):
                errors.append(f"proposals/{pid}: evidenceRefs.{k} must be a list")
                continue
            seen = set()
            for v in refs[k]:
                if not isinstance(v, str) or not v.strip():
                    errors.append(f"proposals/{pid}: evidenceRefs.{k} contains non-string or empty value {v!r}")
                    continue
                if v in seen:
                    errors.append(f"proposals/{pid}: duplicate entry {v!r} in evidenceRefs.{k}")
                seen.add(v)

        for cno in refs.get("bids", []):
            if not isinstance(cno, str):
                continue
            bid = bids_by_control.get(cno)
            if not bid:
                errors.append(f"proposals/{pid}: evidenceRefs.bids references missing controlNo {cno!r}")
                continue
            if bid.get("cityId") != pcity:
                errors.append(
                    f"proposals/{pid}: evidenceRefs.bids {cno!r} cityId={bid.get('cityId')!r} != {pcity!r}"
                )
            if is_bid_flagged_unverified(bid):
                errors.append(
                    f"proposals/{pid}: evidenceRefs.bids references flagged/unverified bid {cno!r} "
                    f"(verificationStatus={bid.get('verificationStatus')!r}, flag={bid.get('dataQualityFlag')!r})"
                )
            bid_date = parse_iso_date(bid.get("openDate"))
            if proposals_updated and bid_date and proposals_updated < bid_date:
                warnings.append(
                    f"proposals/{pid}: proposals.updatedAt ({proposals_updated_raw}) < "
                    f"referenced bid {cno} openDate ({bid.get('openDate')})"
                )

        for cid in refs.get("councils", []):
            if not isinstance(cid, str):
                continue
            c_item = council_by_id.get(cid)
            if not c_item:
                errors.append(f"proposals/{pid}: evidenceRefs.councils references missing id {cid!r}")
                continue
            if c_item.get("cityId") != pcity:
                errors.append(
                    f"proposals/{pid}: evidenceRefs.councils {cid!r} cityId={c_item.get('cityId')!r} != {pcity!r}"
                )

        for pref in refs.get("plans", []):
            if not isinstance(pref, str):
                continue
            if ":" not in pref:
                errors.append(f"proposals/{pid}: evidenceRefs.plans {pref!r} must be '<cityId>:<planKey>'")
                continue
            ref_city, ref_key = pref.split(":", 1)
            if ref_city != pcity:
                errors.append(f"proposals/{pid}: evidenceRefs.plans {pref!r} cityId != {pcity!r}")
            plan_obj = plans_by_city.get(ref_city)
            if not plan_obj:
                errors.append(f"proposals/{pid}: evidenceRefs.plans missing city {ref_city!r}")
            elif ref_key not in VALID_PLAN_KEYS or not plan_obj.get(ref_key):
                errors.append(f"proposals/{pid}: evidenceRefs.plans missing plan key {pref!r}")

        plan_sources = prop.get("planSources")
        if not isinstance(plan_sources, list):
            errors.append(f"proposals/{pid}: missing or non-list planSources")
        else:
            ev_plan_set = set(refs.get("plans", []))
            seen_ps_refs = set()
            for idx, ps in enumerate(plan_sources):
                ctx = f"proposals/{pid}.planSources[{idx}]"
                if not isinstance(ps, dict):
                    errors.append(f"{ctx}: must be an object")
                    continue
                ps_ref = ps.get("ref")
                if not isinstance(ps_ref, str) or not ps_ref.strip():
                    errors.append(f"{ctx}: missing or invalid ref {ps_ref!r}")
                    continue
                if ps_ref in seen_ps_refs:
                    errors.append(f"{ctx}: duplicate ref {ps_ref!r}")
                seen_ps_refs.add(ps_ref)
                if ps_ref not in ev_plan_set:
                    errors.append(f"{ctx}: ref {ps_ref!r} not in evidenceRefs.plans")
                pdf_page = ps.get("pdfPage")
                if pdf_page is not None and (isinstance(pdf_page, bool) or not isinstance(pdf_page, int) or pdf_page < 1):
                    errors.append(f"{ctx}: pdfPage must be null or positive integer, got {pdf_page!r}")
                printed_page = ps.get("printedPage")
                if printed_page is not None and (not isinstance(printed_page, str) or not printed_page.strip()):
                    errors.append(f"{ctx}: printedPage must be null or non-empty string, got {printed_page!r}")
                if ps_ref.endswith(":mayorPolicy") and (pdf_page is not None or printed_page is not None):
                    errors.append(f"{ctx}: mayorPolicy must not specify pdfPage/printedPage (link-only)")
                quote = ps.get("quote")
                if quote is not None:
                    if not isinstance(quote, str):
                        errors.append(f"{ctx}: quote must be null or string, got {quote!r}")
                    elif len(quote) > 40:
                        errors.append(f"{ctx}: quote exceeds 40 chars ({len(quote)})")
                note = ps.get("note")
                if not isinstance(note, str):
                    errors.append(f"{ctx}: note must be a string, got {note!r}")
                elif pdf_page is None and not note.strip():
                    errors.append(f"{ctx}: note must be non-empty when pdfPage is null")
                override_pdf = ps.get("pdfUrl")
                if override_pdf is not None:
                    if not is_valid_http_url(override_pdf):
                        errors.append(f"{ctx}: invalid override pdfUrl {override_pdf!r}")
                if pdf_page is not None and isinstance(pdf_page, int) and not isinstance(pdf_page, bool) and ":" in ps_ref:
                    ref_city, ref_key = ps_ref.split(":", 1)
                    plan_obj = plans_by_city.get(ref_city) or {}
                    sec = plan_obj.get(ref_key) if isinstance(plan_obj.get(ref_key), dict) else {}
                    effective_pdf = override_pdf or sec.get("pdfUrl")
                    if not is_valid_http_url(effective_pdf):
                        errors.append(f"{ctx}: pdfPage={pdf_page} requires valid pdfUrl on plan or planSource")
            for missing_ref in sorted(ev_plan_set - seen_ps_refs):
                errors.append(f"proposals/{pid}: evidenceRefs.plans entry {missing_ref!r} missing from planSources")

        for bref in refs.get("budgets", []):
            if not isinstance(bref, str):
                continue
            if bref != pcity:
                errors.append(f"proposals/{pid}: evidenceRefs.budgets {bref!r} cityId != {pcity!r}")
            if bref not in budgets_by_city:
                errors.append(f"proposals/{pid}: evidenceRefs.budgets missing city {bref!r}")
            elif bref not in budget_item_cities_by_proposal.get(pid, set()):
                errors.append(
                    f"proposals/{pid}: evidenceRefs.budgets includes {bref!r} "
                    f"but no budgets/{bref}.items[].proposalIds references {pid!r}"
                )

        # Reverse bidirectional check: budgets.items[].proposalIds -> proposals.evidenceRefs.budgets
        ev_budget_set = set(refs.get("budgets", []))
        for item_cid in sorted(budget_item_cities_by_proposal.get(pid, set())):
            if item_cid not in ev_budget_set:
                errors.append(
                    f"proposals/{pid}: budgets/{item_cid}.items[].proposalIds references {pid!r} "
                    f"but evidenceRefs.budgets does not include {item_cid!r}"
                )

        # Embedded bid control numbers in visible text must exist in bids.json and in evidenceRefs.bids
        visible_text = extract_proposal_visible_text(prop)
        ev_bid_set = set(refs.get("bids", []))
        for cno in extract_bid_control_nos(visible_text):
            if cno not in bids_by_control:
                errors.append(f"proposals/{pid}: text references nonexistent bid controlNo {cno!r}")
            elif cno not in ev_bid_set:
                errors.append(
                    f"proposals/{pid}: text references bid controlNo {cno!r} missing from evidenceRefs.bids"
                )

        # Per-proposal freshness warnings across all 4 source layers vs lastVerifiedAt
        if lv_date:
            stale_reasons = []
            # 1. plans
            for pref in refs.get("plans", []):
                if isinstance(pref, str) and ":" in pref:
                    rcity, rkey = pref.split(":", 1)
                    sec = (plans_by_city.get(rcity) or {}).get(rkey)
                    p_raw = (sec.get("retrievedAt") if isinstance(sec, dict) else None) or plans_updated_raw
                    p_date = parse_iso_date(p_raw)
                    if p_date and p_date > lv_date:
                        stale_reasons.append(f"plan {pref} ({p_raw})")
            if not refs.get("plans") and plans_updated and plans_updated > lv_date:
                stale_reasons.append(f"plans ({plans_updated_raw})")
            # 2. budgets
            if budgets_updated and budgets_updated > lv_date:
                if refs.get("budgets"):
                    stale_reasons.append(f"参照予算 budgets ({budgets_updated_raw})")
                elif pcity in budgets_by_city:
                    stale_reasons.append(f"予算レイヤー budgets ({budgets_updated_raw})")
            # 3. bids
            if bids_updated and bids_updated > lv_date:
                stale_reasons.append(f"bids ({bids_updated_raw})")
            for cno in refs.get("bids", []):
                bid = bids_by_control.get(cno)
                bd = parse_iso_date(bid.get("openDate")) if bid else None
                if bd and bd > lv_date:
                    stale_reasons.append(f"bid {cno} openDate ({bid.get('openDate')})")
            # 4. council
            if council_updated and council_updated > lv_date:
                stale_reasons.append(f"council ({council_updated_raw})")
            for cid in refs.get("councils", []):
                ci = council_by_id.get(cid)
                ret = str(ci.get("retrievedAt") or "")[:10] if ci else ""
                cd = parse_iso_date(ret)
                if cd and cd > lv_date:
                    stale_reasons.append(f"council {cid} ({ret})")
            if stale_reasons:
                warnings.append(
                    f"proposals/{pid}: lastVerifiedAt ({last_verified}) 要再確認 — "
                    f"更新原典: {', '.join(stale_reasons)}"
                )

        # Text state mismatch warning: all referenced councils confirmed, yet text claims unconfirmed/provisional
        ref_councils = [council_by_id[cid] for cid in refs.get("councils", []) if cid in council_by_id]
        if ref_councils and all(c.get("status") == "confirmed" for c in ref_councils):
            check_prose = f"{summary30 or ''}\n{(confidence or {}).get('reason') or ''}"
            if "答弁未確認" in check_prose or "provisional" in check_prose.lower():
                warnings.append(
                    f"proposals/{pid}: 参照議会が全件 confirmed なのに summary30/confidence.reason に "
                    "'答弁未確認' または 'provisional' が残っています"
                )

    prop_exceptions = layers["proposals"].get("exceptions", [])
    if not isinstance(prop_exceptions, list):
        errors.append("proposals.exceptions: must be a list")
    else:
        for idx, ex in enumerate(prop_exceptions):
            ctx = f"proposals.exceptions[{idx}]"
            if not isinstance(ex, dict):
                errors.append(f"{ctx}: must be an object")
                continue
            for req_k in ("id", "title", "abolishedAt", "reason"):
                if not isinstance(ex.get(req_k), str) or not ex.get(req_k).strip():
                    errors.append(f"{ctx}: missing or invalid {req_k!r}")
            if ex.get("abolishedAt") and not parse_iso_date(ex.get("abolishedAt")):
                errors.append(f"{ctx}: abolishedAt must be ISO date")

    ledger_path = root / "state" / "collection-ledger.json"
    if ledger_path.exists():
        _validate_ledger(ledger_path, errors)

    queue_path = root / DEFAULT_REVIEW_QUEUE_REL
    if queue_path.exists():
        _validate_review_queue(queue_path, proposals_by_id, errors)

    pk_path = root / DEFAULT_PRODUCT_KEYWORDS_REL
    pk_count = 0
    if pk_path.exists():
        pk_count = _validate_product_keywords(pk_path, errors)
    elif root.resolve() == ROOT.resolve():
        errors.append(f"product-keywords file missing: {pk_path}")

    current_metrics = {
        "layers": {
            "plans": len(layers["plans"].get("items", [])),
            "budgets": len(layers["budgets"].get("items", [])),
            "bids": len(layers["bids"].get("items", [])),
            "proposals": len(layers["proposals"].get("items", [])),
            "council": len(items),
        },
        "confirmed": index["counts"]["byStatus"].get("confirmed", 0),
        "byCity": dict(index["counts"].get("byCity") or {}),
    }

    if check_baseline:
        resolved_baseline = pathlib.Path(baseline_path) if baseline_path else (root / DEFAULT_BASELINE_REL)
        if resolved_baseline.exists():
            _compare_baseline(current_metrics, load(resolved_baseline), errors)
        elif baseline_path is not None or root.resolve() == ROOT.resolve():
            errors.append(f"baseline file missing: {resolved_baseline}")

    summary = {
        "council_total": len(items),
        "by_status": index["counts"]["byStatus"],
        "by_session": index["counts"]["bySessionKey"],
        "by_city": index["counts"]["byCity"],
        "layers": current_metrics["layers"],
        "proposals_total": len(layers["proposals"].get("items", [])),
        "product_keywords_total": pk_count,
        "warnings": len(warnings),
    }
    return errors, warnings, summary


def write_baseline(summary, out_path, reason):
    payload = {
        "schemaVersion": 1,
        "updatedAt": datetime.date.today().isoformat(),
        "reason": reason.strip(),
        "layers": summary["layers"],
        "council": {
            "total": summary["council_total"],
            "confirmed": summary["by_status"].get("confirmed", 0),
            "byCity": summary["by_city"],
        },
    }
    out_path = pathlib.Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Validate all public data layers and baseline.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--baseline", help="Path to baseline JSON (validation-baseline.json or manifest.json)")
    parser.add_argument("--no-baseline", action="store_true", help="Skip baseline comparison (debug only)")
    parser.add_argument("--update-baseline", action="store_true",
                        help="Update state/validation-baseline.json after passing non-baseline checks")
    parser.add_argument("--reason", default="", help="Reason required when using --update-baseline")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = pathlib.Path(args.root)
    if args.update_baseline:
        if not args.reason.strip():
            print("FAIL: --update-baseline requires non-empty --reason", file=sys.stderr)
            return 2
        errors, warnings, summary = validate(root, baseline_path=args.baseline, check_baseline=False)
        for warn in warnings:
            print("WARN:", warn)
        if errors:
            print("FAIL")
            for error in errors:
                print("-", error)
            return 1
        target = pathlib.Path(args.baseline) if args.baseline else (root / DEFAULT_BASELINE_REL)
        write_baseline(summary, target, args.reason)
        print(f"UPDATED baseline={target} reason={args.reason.strip()!r} "
              f"council={summary['council_total']} confirmed={summary['by_status'].get('confirmed', 0)}")
        return 0

    errors, warnings, summary = validate(
        root,
        baseline_path=args.baseline,
        check_baseline=not args.no_baseline,
    )
    for warn in warnings:
        print("WARN:", warn)
    if errors:
        print("FAIL")
        for error in errors:
            print("-", error)
        return 1
    print(f"OK council={summary['council_total']} "
          f"proposals={summary['proposals_total']} "
          f"product_keywords={summary['product_keywords_total']} "
          f"warnings={summary['warnings']} "
          f"status={summary['by_status']} "
          f"sessions={summary['by_session']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
