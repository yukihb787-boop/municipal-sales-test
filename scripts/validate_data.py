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
import collections
import datetime
import fnmatch
import json
import pathlib
import re
import subprocess
import sys
import unicodedata
from urllib.parse import urlparse

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from app_meta import (  # noqa: E402
    BID_CHANNEL_LABELS,
    BLOCKED_BID_VERIFICATION_STATUSES,
    BUDGET_STATUS_LABELS,
    FORBIDDEN_LEGACY_NOTE_TOKENS,
    FORBIDDEN_BID_URL_TOKENS,
    FORBIDDEN_VISIBLE_TOKENS,
    PLAN_KEYS as VALID_PLAN_KEYS,
    REQUIRED_SOURCE_LAYER_KEYS,
    VALID_BID_AMOUNT_BASES,
    VALID_BID_CATEGORIES,
    VALID_BID_CHANNELS,
    VALID_BID_CONTRACT_STATUSES,
    VALID_BID_DIRECT_LINK_STATUSES,
    VALID_BID_EXCEPTION_STATUSES,
    VALID_BID_TAX_TYPES,
    VALID_BID_VERIFICATION_STATUSES,
    VALID_CITY_IDS,
    VALID_CITY_STATUSES,
    VALID_CITY_TIERS,
    VALID_CONFIDENCE_LEVELS,
    VALID_COUNCIL_SOURCE_KINDS,
    VALID_LEDGER_STATES as _VALID_LEDGER_STATES_TUPLE,
    VALID_PASCO_FIELDS,
    VALID_PDF_TEXT_STATUSES,
    VALID_PRODUCT_PRIORITIES,
    VALID_PROPOSAL_AI_STATES,
    classify_url_specificity,
)
from atomic_io import atomic_write_json  # noqa: E402
from bids_loader import (  # noqa: E402
    BIDS_DETAIL_SCHEMA_VERSION,
    BIDS_INDEX_REL,
    DETAIL_STORAGE_FIELDS as BID_DETAIL_STORAGE_FIELDS,
    INDEX_FIELDS_SET as BID_INDEX_FIELDS_SET,
    build_bid_lookup,
    compute_bids_counts,
    get_bid_key,
    has_split_bids,
    is_ambiguous_bid_ref,
    is_delta_bids_city_payload,
    is_split_bids_index,
    merge_bid_item,
    resolve_bid_ref,
)
from build_app_meta import OUT_REL as APP_META_JS_REL, SRC_REL as APP_META_JSON_REL, build_app_meta  # noqa: E402
from build_council_data import (  # noqa: E402
    CITY_NAMES,
    INDEX_FIELDS,
    PROGRESS_BUCKETS,
    PUBLIC_FIELDS,
    STATUSES,
)
from check_pwa_cache import check_pwa_consistency  # noqa: E402
from council_loader import (  # noqa: E402
    COUNCIL_DETAIL_SCHEMA_VERSION,
    DETAIL_FIELDS,
    is_delta_city_payload,
    merge_council_item,
)
from sync_source_snapshots import (  # noqa: E402
    DEFAULT_SNAPSHOTS_REL,
    SNAPSHOT_LAYERS,
    build_source_lookups,
    diff_proposal_source_snapshot,
)

FISCAL_YEAR_RE = re.compile(r"^\d{4}$")
BUDGET_ITEM_ID_RE = re.compile(r"^[a-z0-9_]+$")
VALID_BUDGET_STATUSES = set(BUDGET_STATUS_LABELS.keys())
VALID_EVENT_STATUSES = {"upcoming", "done", "cancelled"}

VALID_PROGRESS_BUCKETS = set(PROGRESS_BUCKETS.values())
VALID_LEDGER_STATES = set(_VALID_LEDGER_STATES_TUPLE)
SESSION_KEY_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
MONTH_DAY_RE = re.compile(r"^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$")
SOURCE_HASH_RE = re.compile(r"^[0-9a-f]{8}$")
DEFAULT_SOURCES_CONFIG_REL = pathlib.Path("config") / "sources.json"
DEFAULT_KNOWN_GAPS_REL = pathlib.Path("config") / "known-gaps.json"
DEFAULT_SESSIONS_CONFIG_REL = pathlib.Path("config") / "sessions.json"

EVIDENCE_KEYS = ("bids", "councils", "plans", "budgets")
LEDGER_STATES_NEEDING_NEXT_CHECK = {"pending_publication", "partial", "fetch_error"}
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
BID_CONTROL_NO_RE = re.compile(
    r"(?:契第\d+-\d+号|市HP-\d{8}-[A-Za-z0-9]+|(?<![0-9,\.\-])20\d{9}(?![0-9,\.\-])|(?<![0-9,\.\-])\d{6}(?![0-9,\.\-円千万億㎡％%件人名年]))"
)
REVIEW_QUEUE_STATUSES = {"open", "in_review", "resolved", "dismissed"}
REVIEW_QUEUE_PRIORITIES = {"high", "medium", "low"}
DEFAULT_BASELINE_REL = pathlib.Path("state") / "validation-baseline.json"
DEFAULT_REVIEW_QUEUE_REL = pathlib.Path("state") / "proposal-review-queue.json"
DEFAULT_REVIEW_SUMMARY_REL = pathlib.Path("state") / "proposal-review-summary.json"
DEFAULT_PRODUCT_KEYWORDS_REL = pathlib.Path("config") / "product-keywords.json"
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
            if isinstance(q, dict):
                for q_key in ("text", "targetIssue", "followUp"):
                    if isinstance(q.get(q_key), str):
                        parts.append(q[q_key])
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


def _validate_ledger(ledger_path, errors, council_index=None):
    ledger = load(ledger_path)
    schema_ver = ledger.get("schemaVersion")
    if schema_ver not in (2, 3):
        errors.append(f"ledger: schemaVersion must be 2 or 3, got {schema_ver!r}")
    layers_sec = ledger.get("layers")
    if schema_ver == 3 and not isinstance(layers_sec, dict):
        errors.append("ledger: schemaVersion=3 requires layers object")
    if isinstance(layers_sec, dict):
        for lkey in REQUIRED_SOURCE_LAYER_KEYS:
            if lkey in layers_sec and not isinstance(layers_sec[lkey], dict):
                errors.append(f"ledger.layers.{lkey}: must be an object")
        if isinstance(layers_sec.get("council"), dict):
            if "totalCells" in layers_sec["council"] and isinstance(ledger.get("cells"), list):
                if layers_sec["council"]["totalCells"] != len(ledger["cells"]):
                    errors.append(
                        f"ledger.layers.council.totalCells ({layers_sec['council']['totalCells']!r}) != len(cells) ({len(ledger['cells'])})"
                    )
        # A-05: bids cities with unverifiedCount > 0 must not be marked complete
        if isinstance(layers_sec.get("bids"), dict):
            for bc in layers_sec["bids"].get("byCity") or []:
                if not isinstance(bc, dict):
                    continue
                unv_cnt = bc.get("unverifiedCount")
                if (
                    isinstance(unv_cnt, int)
                    and not isinstance(unv_cnt, bool)
                    and unv_cnt > 0
                    and bc.get("state") == "complete"
                ):
                    errors.append(
                        f"ledger.layers.bids.byCity({bc.get('cityId')}): state='complete' with unverifiedCount={unv_cnt}"
                    )
    cells = ledger.get("cells")
    if not isinstance(cells, list):
        errors.append("ledger: cells must be a list")
        return
    valid_states = set(ledger.get("states") or []) or VALID_LEDGER_STATES
    seen_cell_keys = set()
    ledger_by_key = {}
    for idx, cell in enumerate(cells):
        ctx = f"ledger.cells[{idx}]({cell.get('cityId')}/{cell.get('sessionKey')})" if isinstance(cell, dict) else f"ledger.cells[{idx}]"
        if not isinstance(cell, dict):
            errors.append(f"{ctx}: must be an object")
            continue
        city_id = cell.get("cityId")
        session_key = cell.get("sessionKey")
        if city_id not in VALID_CITY_IDS:
            errors.append(f"{ctx}: invalid cityId {city_id!r}")
        if not isinstance(session_key, str) or not SESSION_KEY_RE.match(session_key):
            errors.append(f"{ctx}: invalid sessionKey {session_key!r}")
        cell_key = (city_id, session_key)
        if cell_key in seen_cell_keys:
            errors.append(f"{ctx}: duplicate ledger cell {cell_key!r}")
        else:
            seen_cell_keys.add(cell_key)
            ledger_by_key[cell_key] = cell

        state = cell.get("state")
        if valid_states and state not in valid_states:
            errors.append(f"{ctx}: invalid state {state!r}")

        pop = cell.get("populationCount")
        if pop is not None and (isinstance(pop, bool) or not isinstance(pop, int) or pop < 0):
            errors.append(f"{ctx}: populationCount must be null or non-negative int, got {pop!r}")

        fetched = cell.get("fetchedCount")
        if isinstance(fetched, bool) or not isinstance(fetched, int) or fetched < 0:
            errors.append(f"{ctx}: fetchedCount must be non-negative int, got {fetched!r}")

        adopted = cell.get("adopted")
        if isinstance(adopted, bool) or not isinstance(adopted, int) or adopted < 0:
            errors.append(f"{ctx}: adopted must be non-negative int, got {adopted!r}")
        elif (
            isinstance(fetched, int) and not isinstance(fetched, bool) and adopted > fetched
        ):
            errors.append(f"{ctx}: adopted ({adopted}) > fetchedCount ({fetched})")
        if (
            pop is not None and not isinstance(pop, bool) and isinstance(pop, int)
            and isinstance(fetched, int) and not isinstance(fetched, bool)
            and fetched > pop
        ):
            errors.append(f"{ctx}: fetchedCount ({fetched}) > populationCount ({pop})")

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

        unconfirmed = cell.get("unconfirmed")
        if state == "complete":
            if fetch_error is not None:
                errors.append(f"{ctx}: state='complete' must not have fetchError")
            if isinstance(unconfirmed, int) and not isinstance(unconfirmed, bool) and unconfirmed > 0:
                errors.append(f"{ctx}: state='complete' must have unconfirmed==0, got {unconfirmed}")
            if pop is None:
                errors.append(f"{ctx}: state='complete' requires verified populationCount (use 'complete_unverified_population' when null)")
            elif isinstance(pop, int) and not isinstance(pop, bool) and isinstance(fetched, int) and not isinstance(fetched, bool) and fetched < pop:
                errors.append(f"{ctx}: state='complete' with fetchedCount ({fetched}) < populationCount ({pop})")
        elif state == "complete_unverified_population":
            if fetch_error is not None:
                errors.append(f"{ctx}: state='complete_unverified_population' must not have fetchError")
            if isinstance(unconfirmed, int) and not isinstance(unconfirmed, bool) and unconfirmed > 0:
                errors.append(f"{ctx}: state='complete_unverified_population' must have unconfirmed==0, got {unconfirmed}")
            if pop is not None:
                errors.append(f"{ctx}: state='complete_unverified_population' must have populationCount=null, got {pop!r}")

        if "lastAttemptKey" in cell:
            lak = cell.get("lastAttemptKey")
            if lak is not None and (not isinstance(lak, str) or not lak.strip()):
                errors.append(f"{ctx}: lastAttemptKey must be null or non-empty string, got {lak!r}")

    if isinstance(council_index, dict) and isinstance(council_index.get("items"), list):
        grouped = collections.defaultdict(list)
        for it in council_index["items"]:
            if isinstance(it, dict) and it.get("cityId") and it.get("sessionKey"):
                grouped[(it["cityId"], it["sessionKey"])].append(it)
        for gkey in sorted(grouped):
            if gkey not in ledger_by_key:
                errors.append(f"ledger: missing cell for council group {gkey[0]}/{gkey[1]}")
        for ckey, cell in ledger_by_key.items():
            ctx = f"ledger.cells({ckey[0]}/{ckey[1]})"
            sub = grouped.get(ckey, [])
            actual_adopted = len(sub)
            actual_by_status = dict(collections.Counter(i.get("status") for i in sub))
            actual_closed = sum(1 for i in sub if i.get("closed"))
            actual_unconfirmed = actual_adopted - actual_by_status.get("confirmed", 0) - actual_closed
            if cell.get("adopted") != actual_adopted:
                errors.append(f"{ctx}: adopted ({cell.get('adopted')!r}) != council index ({actual_adopted})")
            if cell.get("byStatus") != actual_by_status:
                errors.append(f"{ctx}: byStatus ({cell.get('byStatus')!r}) != council index ({actual_by_status!r})")
            if cell.get("closedWithdrawn") != actual_closed:
                errors.append(
                    f"{ctx}: closedWithdrawn ({cell.get('closedWithdrawn')!r}) != council index ({actual_closed})"
                )
            if cell.get("unconfirmed") != actual_unconfirmed:
                errors.append(
                    f"{ctx}: unconfirmed ({cell.get('unconfirmed')!r}) != council index ({actual_unconfirmed})"
                )


def _validate_review_queue(queue_path, proposals_by_id, errors, abolished_ids=None):
    queue = load(queue_path)
    schema_ver = queue.get("schemaVersion")
    if schema_ver not in (1, 2):
        errors.append(f"review_queue: schemaVersion must be 1 or 2, got {schema_ver!r}")
    if "updatedAt" in queue and not parse_iso_date(queue.get("updatedAt")):
        errors.append(f"review_queue: updatedAt must be a valid ISO date, got {queue.get('updatedAt')!r}")
    items = queue.get("items")
    if not isinstance(items, list):
        errors.append("review_queue: items must be a list")
        return
    valid_statuses = set(queue.get("statuses") or REVIEW_QUEUE_STATUSES)
    valid_priorities = set(queue.get("priorities") or REVIEW_QUEUE_PRIORITIES)
    abolished = set(abolished_ids or ())
    seen_ids = set()
    status_counts = collections.Counter()
    ordered_risk_open = 0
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
        if schema_ver == 2:
            sh = item.get("sourceHash")
            if not isinstance(sh, str) or not SOURCE_HASH_RE.match(sh):
                errors.append(f"{ctx}: schemaVersion=2 requires 8-hex sourceHash, got {sh!r}")
            elif isinstance(qid, str) and not qid.endswith(f":{sh}"):
                errors.append(f"{ctx}: queueId {qid!r} must end with ':{sh}'")
        status = item.get("status")
        if status not in valid_statuses:
            errors.append(f"{ctx}: invalid status {status!r}")
        else:
            status_counts[status] += 1
        priority = item.get("priority")
        if priority is not None and priority not in valid_priorities:
            errors.append(f"{ctx}: invalid priority {priority!r}")
        if status in ("open", "in_review") and item.get("orderedRisk"):
            ordered_risk_open += 1

        kind = item.get("kind")
        pid = item.get("proposalId")
        if kind == "product_keyword_match":
            if pid is not None and (not isinstance(pid, str) or not pid.strip() or (proposals_by_id and pid not in proposals_by_id)):
                errors.append(f"{ctx}: invalid proposalId {pid!r} for kind='product_keyword_match'")
            city_id = item.get("cityId")
            if city_id not in VALID_CITY_IDS:
                errors.append(f"{ctx}: kind='product_keyword_match' requires valid cityId, got {city_id!r}")
            pms = item.get("productMatches")
            if not isinstance(pms, list) or not pms:
                errors.append(f"{ctx}: kind='product_keyword_match' requires non-empty productMatches list")
        else:
            if not isinstance(pid, str) or not pid.strip():
                errors.append(f"{ctx}: proposalId must be a non-empty string, got {pid!r}")
            elif proposals_by_id and pid not in proposals_by_id:
                if pid in abolished:
                    if status in ("open", "in_review"):
                        errors.append(
                            f"{ctx}: proposalId {pid!r} is abolished (in exceptions) and must not remain {status!r}"
                        )
                else:
                    errors.append(f"{ctx}: proposalId {pid!r} not found in proposals.json")

    summary = queue.get("summary")
    if isinstance(summary, dict):
        expected_summary = {
            "total": len(items),
            "open": status_counts.get("open", 0),
            "in_review": status_counts.get("in_review", 0),
            "resolved": status_counts.get("resolved", 0),
            "dismissed": status_counts.get("dismissed", 0),
            "orderedRiskOpen": ordered_risk_open,
        }
        for key, expected_val in expected_summary.items():
            if summary.get(key) != expected_val:
                errors.append(
                    f"review_queue.summary.{key} ({summary.get(key)!r}) != actual ({expected_val})"
                )


def _validate_sources_config(sources_path, errors, expected_city_ids=None):
    data = load(sources_path)
    if not isinstance(data, dict):
        errors.append("sources_config: root must be an object")
        return
    ver = data.get("version")
    if isinstance(ver, bool) or not isinstance(ver, int) or ver < 1:
        errors.append(f"sources_config: version must be positive int, got {ver!r}")
    if not parse_iso_date(data.get("updatedAt")):
        errors.append(f"sources_config: updatedAt must be a valid ISO date, got {data.get('updatedAt')!r}")
    cs = data.get("councilSources")
    if not isinstance(cs, list) or not cs:
        errors.append("sources_config: councilSources must be a non-empty list")
    else:
        seen_cities = set()
        for idx, row in enumerate(cs):
            ctx = f"sources_config.councilSources[{idx}]"
            if not isinstance(row, dict):
                errors.append(f"{ctx}: must be an object")
                continue
            cid = row.get("cityId")
            if cid not in VALID_CITY_IDS:
                errors.append(f"{ctx}: invalid cityId {cid!r}")
            elif cid in seen_cities:
                errors.append(f"{ctx}: duplicate cityId {cid!r}")
            else:
                seen_cities.add(cid)
            if not isinstance(row.get("name"), str) or not row.get("name").strip():
                errors.append(f"{ctx}: name must be a non-empty string")
            for ufield in ("minutes", "questionList"):
                uval = row.get(ufield)
                if uval is not None and not is_valid_http_url(uval):
                    errors.append(f"{ctx}.{ufield}: invalid http/https URL {uval!r}")
            mws = row.get("maintenanceWindows")
            if mws is not None:
                if not isinstance(mws, list):
                    errors.append(f"{ctx}.maintenanceWindows: must be a list")
                else:
                    for mw_idx, mw in enumerate(mws):
                        mw_ctx = f"{ctx}.maintenanceWindows[{mw_idx}]"
                        if not isinstance(mw, dict):
                            errors.append(f"{mw_ctx}: must be an object")
                            continue
                        has_md = all(k in mw for k in ("monthDayStart", "monthDayEnd", "resumeMonthDay"))
                        has_iso = all(k in mw for k in ("start", "end", "resume"))
                        if has_md:
                            for mk in ("monthDayStart", "monthDayEnd", "resumeMonthDay"):
                                if not isinstance(mw.get(mk), str) or not MONTH_DAY_RE.match(mw.get(mk)):
                                    errors.append(f"{mw_ctx}.{mk}: invalid MM-DD {mw.get(mk)!r}")
                        elif has_iso:
                            for ik in ("start", "end", "resume"):
                                if not parse_iso_date(mw.get(ik)):
                                    errors.append(f"{mw_ctx}.{ik}: invalid ISO date {mw.get(ik)!r}")
                        else:
                            errors.append(
                                f"{mw_ctx}: must define monthDayStart/monthDayEnd/resumeMonthDay or start/end/resume"
                            )
        if expected_city_ids:
            missing = sorted(set(expected_city_ids) - seen_cities)
            if missing:
                errors.append(f"sources_config.councilSources: missing cities {missing!r}")

    layers_cfg = data.get("layers")
    if not isinstance(layers_cfg, dict):
        errors.append("sources_config: layers must be an object")
    else:
        for req_key in REQUIRED_SOURCE_LAYER_KEYS:
            lobj = layers_cfg.get(req_key)
            if not isinstance(lobj, dict):
                errors.append(f"sources_config.layers.{req_key}: missing or not an object")
                continue
            cadence = lobj.get("cadenceDays")
            if isinstance(cadence, bool) or not isinstance(cadence, int) or cadence < 1:
                errors.append(
                    f"sources_config.layers.{req_key}.cadenceDays: must be positive int, got {cadence!r}"
                )

    bid_sources = data.get("bidSources")
    if bid_sources is not None:
        if not isinstance(bid_sources, dict):
            errors.append("sources_config.bidSources: must be an object")
        else:
            portal = bid_sources.get("portal")
            if not isinstance(portal, dict) or not is_valid_http_url(portal.get("url")):
                errors.append("sources_config.bidSources.portal.url: invalid or missing http/https URL")
            bcities = bid_sources.get("cities")
            if not isinstance(bcities, list):
                errors.append("sources_config.bidSources.cities: must be a list")
            else:
                for idx, row in enumerate(bcities):
                    ctx = f"sources_config.bidSources.cities[{idx}]"
                    if not isinstance(row, dict):
                        errors.append(f"{ctx}: must be an object")
                        continue
                    if row.get("cityId") not in VALID_CITY_IDS:
                        errors.append(f"{ctx}: invalid cityId {row.get('cityId')!r}")
                    for ufield in ("cityResultPage", "indexUrl"):
                        uv = row.get(ufield)
                        if uv is not None and not is_valid_http_url(uv):
                            errors.append(f"{ctx}.{ufield}: invalid http/https URL {uv!r}")
                    cats = row.get("coversCategories")
                    if cats is not None:
                        if not isinstance(cats, list):
                            errors.append(f"{ctx}.coversCategories: must be a list")
                        else:
                            for cat in cats:
                                if cat not in VALID_BID_CATEGORIES:
                                    errors.append(f"{ctx}.coversCategories: invalid category {cat!r}")

    for list_key, url_fields in (
        ("budgetSources", ("officialUrl", "indexUrl")),
        ("planSources", ("officialUrl", "comprehensivePlanUrl", "dxPlanUrl", "mayorPolicyUrl", "mayorPolicyIndexUrl")),
    ):
        entries = data.get(list_key)
        if entries is None:
            continue
        if not isinstance(entries, list):
            errors.append(f"sources_config.{list_key}: must be a list")
            continue
        for idx, row in enumerate(entries):
            ctx = f"sources_config.{list_key}[{idx}]"
            if not isinstance(row, dict):
                errors.append(f"{ctx}: must be an object")
                continue
            if row.get("cityId") not in VALID_CITY_IDS:
                errors.append(f"{ctx}: invalid cityId {row.get('cityId')!r}")
            for uf in url_fields:
                uv = row.get(uf)
                if uv is not None and not is_valid_http_url(uv):
                    errors.append(f"{ctx}.{uf}: invalid http/https URL {uv!r}")

    holiday_windows = data.get("freshnessHolidayWindows")
    if holiday_windows is not None:
        if not isinstance(holiday_windows, list):
            errors.append("sources_config.freshnessHolidayWindows: must be a list")
        else:
            seen_hw_ids = set()
            for idx, hw in enumerate(holiday_windows):
                ctx = f"sources_config.freshnessHolidayWindows[{idx}]"
                if not isinstance(hw, dict):
                    errors.append(f"{ctx}: must be an object")
                    continue
                hid = hw.get("id")
                if not isinstance(hid, str) or not hid.strip():
                    errors.append(f"{ctx}: missing or invalid id {hid!r}")
                elif hid in seen_hw_ids:
                    errors.append(f"{ctx}: duplicate id {hid!r}")
                else:
                    seen_hw_ids.add(hid)
                if not isinstance(hw.get("enabled"), bool):
                    errors.append(f"{ctx}.enabled: must be boolean, got {hw.get('enabled')!r}")
                for mk in ("monthDayStart", "monthDayEnd"):
                    if not isinstance(hw.get(mk), str) or not MONTH_DAY_RE.match(hw.get(mk)):
                        errors.append(f"{ctx}.{mk}: invalid MM-DD {hw.get(mk)!r}")
                sd = hw.get("shiftDays")
                if isinstance(sd, bool) or not isinstance(sd, int) or sd < 0:
                    errors.append(f"{ctx}.shiftDays: must be non-negative int, got {sd!r}")

    sched_events = data.get("scheduledEvents")
    if sched_events is not None:
        if not isinstance(sched_events, list):
            errors.append("sources_config.scheduledEvents: must be a list")
        else:
            seen_ev_ids = set()
            for idx, ev in enumerate(sched_events):
                ctx = f"sources_config.scheduledEvents[{idx}]"
                if not isinstance(ev, dict):
                    errors.append(f"{ctx}: must be an object")
                    continue
                ev_id = ev.get("id")
                if not isinstance(ev_id, str) or not ev_id.strip():
                    errors.append(f"{ctx}: missing or invalid id {ev_id!r}")
                elif ev_id in seen_ev_ids:
                    errors.append(f"{ctx}: duplicate id {ev_id!r}")
                else:
                    seen_ev_ids.add(ev_id)
                ecity = ev.get("cityId")
                if ecity != "*" and ecity not in VALID_CITY_IDS:
                    errors.append(f"{ctx}: invalid cityId {ecity!r}")
                if ev.get("layer") not in REQUIRED_SOURCE_LAYER_KEYS:
                    errors.append(f"{ctx}: invalid layer {ev.get('layer')!r}")
                if not parse_iso_date(ev.get("dueDate")):
                    errors.append(f"{ctx}: invalid dueDate {ev.get('dueDate')!r}")
                if ev.get("status") not in VALID_EVENT_STATUSES:
                    errors.append(f"{ctx}: invalid status {ev.get('status')!r}")
                if ev.get("sourceUrl") is not None and not is_valid_http_url(ev.get("sourceUrl")):
                    errors.append(f"{ctx}.sourceUrl: invalid http/https URL {ev.get('sourceUrl')!r}")


def _validate_sessions_config(sessions_path, errors):
    data = load(sessions_path)
    if not isinstance(data, dict):
        errors.append("sessions_config: root must be an object")
        return
    if data.get("schemaVersion") != 1:
        errors.append(f"sessions_config: schemaVersion must be 1, got {data.get('schemaVersion')!r}")
    if not parse_iso_date(data.get("updatedAt")):
        errors.append(f"sessions_config: updatedAt must be a valid ISO date, got {data.get('updatedAt')!r}")
    sessions = data.get("sessions")
    if not isinstance(sessions, list) or not sessions:
        errors.append("sessions_config: sessions must be a non-empty list")
        return
    seen = set()
    for idx, sk in enumerate(sessions):
        if not isinstance(sk, str) or not SESSION_KEY_RE.match(sk):
            errors.append(f"sessions_config.sessions[{idx}]: invalid sessionKey {sk!r}")
        elif sk in seen:
            errors.append(f"sessions_config.sessions[{idx}]: duplicate sessionKey {sk!r}")
        else:
            seen.add(sk)


def _validate_known_gaps_config(gaps_path, errors):
    data = load(gaps_path)
    if not isinstance(data, list):
        errors.append("known_gaps: root must be a list")
        return
    for idx, entry in enumerate(data):
        ctx = f"known_gaps[{idx}]"
        if not isinstance(entry, dict):
            errors.append(f"{ctx}: must be an object")
            continue
        cid = entry.get("cityId")
        if cid != "*" and cid not in VALID_CITY_IDS:
            errors.append(f"{ctx}: cityId must be '*' or valid cityId, got {cid!r}")
        sk = entry.get("sessionKey")
        if sk is not None and (not isinstance(sk, str) or not SESSION_KEY_RE.match(sk)):
            errors.append(f"{ctx}: sessionKey must be null or YYYY-MM, got {sk!r}")
        items_cnt = entry.get("items")
        if items_cnt is not None and (isinstance(items_cnt, bool) or not isinstance(items_cnt, int) or items_cnt < 0):
            errors.append(f"{ctx}: items must be null or non-negative int, got {items_cnt!r}")
        state = entry.get("state")
        if state not in VALID_LEDGER_STATES:
            errors.append(f"{ctx}: invalid state {state!r}")
        reason = entry.get("reason")
        if not isinstance(reason, str) or not reason.strip():
            errors.append(f"{ctx}: reason must be a non-empty string")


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

    top_sources = data.get("sources")
    has_normalized_sources = False
    if top_sources is not None:
        if not isinstance(top_sources, dict) or not top_sources:
            errors.append("product_keywords: sources must be a non-empty object")
        else:
            has_normalized_sources = True
            for sid, sobj in top_sources.items():
                sctx = f"product_keywords.sources[{sid!r}]"
                if not isinstance(sid, str) or not sid.strip():
                    errors.append(f"{sctx}: sourceId key must be a non-empty string")
                if not isinstance(sobj, dict):
                    errors.append(f"{sctx}: must be an object")
                    continue
                for req_k in ("origin", "permission"):
                    val = sobj.get(req_k)
                    if not isinstance(val, str) or not val.strip():
                        errors.append(f"{sctx}.{req_k} must be a non-empty string")
                if not parse_iso_date(sobj.get("retrievedAt")):
                    errors.append(f"{sctx}.retrievedAt must be a valid ISO date, got {sobj.get('retrievedAt')!r}")
    elif pk_path.resolve() == (ROOT / DEFAULT_PRODUCT_KEYWORDS_REL).resolve():
        errors.append("product_keywords: missing required top-level sources dictionary")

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

        if "officialUrl" in item and item.get("officialUrl") is not None:
            o_url = item.get("officialUrl")
            if not is_valid_http_url(o_url) or urlparse(o_url).scheme != "https":
                errors.append(f"{ctx}: officialUrl must be null or a valid https URL, got {o_url!r}")

        if "officialUrlCheckedAt" in item and item.get("officialUrlCheckedAt") is not None:
            checked_at = item.get("officialUrlCheckedAt")
            if not parse_iso_date(checked_at):
                errors.append(
                    f"{ctx}: officialUrlCheckedAt must be null or a valid ISO date, got {checked_at!r}"
                )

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

        if has_normalized_sources or "sourceId" in item:
            sid = item.get("sourceId")
            if not isinstance(sid, str) or not sid.strip():
                errors.append(f"{ctx}: invalid or missing sourceId {sid!r}")
            elif not isinstance(top_sources, dict) or sid not in top_sources:
                errors.append(f"{ctx}: sourceId {sid!r} not found in top-level sources")
            if "source" in item:
                errors.append(f"{ctx}: redundant inline source is forbidden when using sourceId")
        else:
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


def _parse_gitignore_patterns(gitignore_path):
    if not gitignore_path.exists():
        return []
    pats = []
    for raw in gitignore_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith("!"):
            continue
        pats.append(line)
    return pats


def _matches_gitignore_pattern(rel_posix, patterns):
    name = pathlib.PurePosixPath(rel_posix).name
    for pat in patterns:
        norm = pat.rstrip("/")
        if pat.endswith("/"):
            if rel_posix == norm or rel_posix.startswith(norm + "/") or f"/{norm}/" in f"/{rel_posix}/":
                return True
        elif "/" in norm:
            if fnmatch.fnmatch(rel_posix, norm.lstrip("/")):
                return True
        else:
            if fnmatch.fnmatch(name, norm) or fnmatch.fnmatch(rel_posix, norm):
                return True
    return False


def _validate_repo_hygiene(root, errors, strict_worktree=False):
    """A-15: verify .gitignore guards, no tracked stray artifacts, and detect unignored stray root files."""
    root = pathlib.Path(root)
    gi_path = root / ".gitignore"
    patterns = _parse_gitignore_patterns(gi_path)
    if gi_path.exists() or root.resolve() == ROOT.resolve():
        if not gi_path.exists():
            errors.append("repo_hygiene: .gitignore is missing")
        else:
            if "antigravity-*-report.txt" not in patterns:
                errors.append("repo_hygiene: .gitignore must include 'antigravity-*-report.txt'")
            if ".cache/" not in patterns and ".cache" not in patterns:
                errors.append("repo_hygiene: .gitignore must include '.cache/'")

    if (root / ".git").exists():
        res = subprocess.run(
            ["git", "ls-files"],
            cwd=root,
            capture_output=True,
            text=True,
        )
        if res.returncode == 0:
            for tracked in res.stdout.splitlines():
                rel = tracked.strip()
                if not rel:
                    continue
                is_stray_report = (
                    fnmatch.fnmatch(rel, "antigravity-*.txt")
                    or fnmatch.fnmatch(rel, "antigravity-*.md")
                )
                is_cache_or_pyc = (
                    rel == ".cache"
                    or rel.startswith(".cache/")
                    or rel.endswith(".pyc")
                    or "__pycache__/" in rel
                )
                if is_stray_report or is_cache_or_pyc:
                    errors.append(f"repo_hygiene: forbidden file is git-tracked: {rel}")

    if root.exists():
        for entry in sorted(root.iterdir(), key=lambda p: p.name):
            name = entry.name
            if entry.is_file() and (
                fnmatch.fnmatch(name, "antigravity-*.txt")
                or fnmatch.fnmatch(name, "antigravity-*.md")
            ):
                if strict_worktree:
                    errors.append(f"repo_hygiene: stray work report present in repo root: {name}")
                elif not _matches_gitignore_pattern(name, patterns):
                    errors.append(f"repo_hygiene: unignored stray work report in repo root: {name}")
            elif strict_worktree and entry.is_dir() and name == ".cache":
                errors.append("repo_hygiene: .cache/ directory present in repo root")


def validate(root=ROOT, baseline_path=None, check_baseline=True, strict_worktree=False):
    root = pathlib.Path(root)
    errors = []
    warnings = []

    manifest = load(root / "data" / "manifest.json")
    manifest_generated_at = manifest.get("generatedAt")
    if not parse_iso_date(manifest_generated_at):
        errors.append(f"manifest: invalid or missing generatedAt {manifest_generated_at!r}")
    layer_updated_dates = []
    layers = {}
    for name in ["plans", "budgets", "proposals"]:
        data = load(root / "data" / f"{name}.json")
        layers[name] = data
        actual = len(data.get("items", []))
        declared = manifest["layers"][name]["count"]
        if actual != declared:
            errors.append(f"{name}: manifest {declared} != actual {actual}")
        data_updated = data.get("updatedAt")
        manifest_updated = manifest["layers"][name].get("updatedAt")
        if not parse_iso_date(data_updated):
            errors.append(f"{name}: invalid or missing updatedAt {data_updated!r}")
        else:
            layer_updated_dates.append(data_updated)
        if not parse_iso_date(manifest_updated):
            errors.append(f"manifest.layers.{name}: invalid or missing updatedAt {manifest_updated!r}")
        elif parse_iso_date(data_updated) and data_updated != manifest_updated:
            errors.append(
                f"{name}: updatedAt ({data_updated!r}) != manifest.layers.{name}.updatedAt ({manifest_updated!r})"
            )

    # Bids layer: split data/bids/index.json + data/bids/<cityId>.json (or legacy data/bids.json)
    split_bids = has_split_bids(root)
    if root.resolve() == ROOT.resolve() and not split_bids:
        errors.append("bids: expected split format data/bids/index.json + data/bids/<cityId>.json")
    if split_bids:
        bids_index = load(root / BIDS_INDEX_REL)
        if not is_split_bids_index(bids_index):
            errors.append("bids/index: expected format='index'")
        if bids_index.get("schemaVersion") != BIDS_DETAIL_SCHEMA_VERSION:
            errors.append(
                f"bids/index: schemaVersion ({bids_index.get('schemaVersion')!r}) != {BIDS_DETAIL_SCHEMA_VERSION}"
            )
        bids_idx_items = bids_index.get("items") or []
        bids_idx_by_rk = {}
        for idx_i, it in enumerate(bids_idx_items):
            if not isinstance(it, dict):
                errors.append(f"bids/index.items[{idx_i}]: must be an object")
                continue
            extra = set(it) - BID_INDEX_FIELDS_SET
            if extra:
                errors.append(f"bids/index {it.get('controlNo') or idx_i}: non-allowlisted index fields {sorted(extra)}")
            rk = it.get("recordKey")
            if isinstance(rk, str) and rk.strip():
                bids_idx_by_rk[rk] = it
        b_counts = bids_index.get("counts")
        b_cities = bids_index.get("cities") or []
        b_city_ids = [c["cityId"] for c in b_cities if isinstance(c, dict) and c.get("cityId")]
        if isinstance(b_counts, dict):
            expected_b_counts = compute_bids_counts(bids_idx_items, city_ids=b_city_ids or None)
            if b_counts.get("total") != expected_b_counts["total"]:
                errors.append(f"bids/index: counts.total ({b_counts.get('total')!r}) != actual ({expected_b_counts['total']})")
            if b_counts.get("byCity") is not None and b_counts.get("byCity") != expected_b_counts["byCity"]:
                errors.append(f"bids/index: counts.byCity ({b_counts.get('byCity')!r}) != actual ({expected_b_counts['byCity']!r})")
            if (
                b_counts.get("byVerificationStatus") is not None
                and b_counts.get("byVerificationStatus") != expected_b_counts["byVerificationStatus"]
            ):
                errors.append(
                    f"bids/index: counts.byVerificationStatus ({b_counts.get('byVerificationStatus')!r}) "
                    f"!= actual ({expected_b_counts['byVerificationStatus']!r})"
                )

        detail_by_rk = {}
        dup_bid_det_rks = set()
        bid_detail_total = 0
        for c_entry in b_cities:
            cid = c_entry.get("cityId") if isinstance(c_entry, dict) else None
            if not cid:
                continue
            det_path = root / "data" / "bids" / f"{cid}.json"
            if not det_path.exists():
                errors.append(f"bids/{cid}: missing detail file {det_path}")
                continue
            det_payload = load(det_path)
            if det_payload.get("cityId") != cid:
                errors.append(f"bids/{cid}: payload cityId ({det_payload.get('cityId')!r}) != {cid!r}")
            if not is_delta_bids_city_payload(det_payload):
                errors.append(f"bids/{cid}: expected format='delta'")
            if det_payload.get("schemaVersion") != BIDS_DETAIL_SCHEMA_VERSION:
                errors.append(
                    f"bids/{cid}: schemaVersion ({det_payload.get('schemaVersion')!r}) != {BIDS_DETAIL_SCHEMA_VERSION}"
                )
            templates = det_payload.get("templates") if isinstance(det_payload.get("templates"), dict) else {}
            vn_tpl = templates.get("verificationNotes") if isinstance(templates.get("verificationNotes"), dict) else {}
            dlr_tpl = templates.get("directLinkReasons") if isinstance(templates.get("directLinkReasons"), dict) else {}
            src_tpl = templates.get("sources") if isinstance(templates.get("sources"), dict) else {}
            det_items = det_payload.get("items") or []
            bid_detail_total += len(det_items)
            d_counts = det_payload.get("counts")
            if isinstance(d_counts, dict) and d_counts.get("total") != len(det_items):
                errors.append(f"bids/{cid}: counts.total ({d_counts.get('total')!r}) != actual ({len(det_items)})")
            for dit in det_items:
                if not isinstance(dit, dict):
                    errors.append(f"bids/{cid}: detail item must be an object")
                    continue
                rk = dit.get("recordKey")
                extra = set(dit) - BID_DETAIL_STORAGE_FIELDS
                if extra:
                    errors.append(f"bids/{cid} {rk or dit.get('controlNo')}: non-detail fields {sorted(extra)}")
                if "verificationNoteRef" in dit and dit["verificationNoteRef"] not in vn_tpl:
                    errors.append(f"bids/{cid} {rk}: unknown verificationNoteRef {dit['verificationNoteRef']!r}")
                if "directLinkReasonRef" in dit and dit["directLinkReasonRef"] not in dlr_tpl:
                    errors.append(f"bids/{cid} {rk}: unknown directLinkReasonRef {dit['directLinkReasonRef']!r}")
                if "sourceRefs" in dit:
                    if not isinstance(dit["sourceRefs"], list):
                        errors.append(f"bids/{cid} {rk}: sourceRefs must be a list")
                    else:
                        for sr in dit["sourceRefs"]:
                            if isinstance(sr, str) and sr not in src_tpl:
                                errors.append(f"bids/{cid} {rk}: unknown sourceRefs entry {sr!r}")
                if rk in detail_by_rk:
                    dup_bid_det_rks.add(rk)
                elif rk:
                    detail_by_rk[rk] = (dit, templates, cid)

        if dup_bid_det_rks:
            errors.append(f"duplicate bid recordKeys in detail files: {sorted(dup_bid_det_rks)[:10]}")
        if bid_detail_total != len(bids_idx_items):
            errors.append(f"bids detail total {bid_detail_total} != index {len(bids_idx_items)}")
        only_b_idx = sorted(set(bids_idx_by_rk) - set(detail_by_rk))
        only_b_det = sorted(set(detail_by_rk) - set(bids_idx_by_rk))
        if only_b_idx:
            errors.append(f"bids index/detail mismatch: only in index {only_b_idx[:10]}")
        if only_b_det:
            errors.append(f"bids index/detail mismatch: only in detail {only_b_det[:10]}")

        merged_bid_items = []
        for idx_it in bids_idx_items:
            rk = idx_it.get("recordKey")
            if rk in detail_by_rk:
                dit, tpl, det_cid = detail_by_rk[rk]
                if idx_it.get("cityId") != det_cid:
                    errors.append(f"bids/{det_cid} {rk}: index cityId ({idx_it.get('cityId')!r}) != {det_cid!r}")
                if dit.get("controlNo") != idx_it.get("controlNo"):
                    errors.append(f"bids/{det_cid} {rk}: controlNo mismatch between index and detail")
                merged_b = merge_bid_item(idx_it, dit, templates=tpl)
                pts = merged_b.get("participants")
                expected_pc = len(pts) if isinstance(pts, list) and len(pts) > 0 else None
                if idx_it.get("participantsCount") != expected_pc:
                    errors.append(
                        f"bids/{det_cid} {rk}: index participantsCount ({idx_it.get('participantsCount')!r}) != actual ({expected_pc!r})"
                    )
                merged_bid_items.append(merged_b)
            else:
                merged_bid_items.append(merge_bid_item(idx_it, None))

        bids_data = {
            "updatedAt": bids_index.get("updatedAt"),
            "reconciledAt": bids_index.get("reconciledAt"),
            "exceptions": bids_index.get("exceptions") or [],
            "deletedRecords": bids_index.get("deletedRecords"),
            "items": merged_bid_items,
        }
    else:
        bids_data = load(root / "data" / "bids.json")

    layers["bids"] = bids_data
    actual_bids = len(bids_data.get("items", []))
    declared_bids = manifest["layers"]["bids"]["count"]
    if actual_bids != declared_bids:
        errors.append(f"bids: manifest {declared_bids} != actual {actual_bids}")
    bids_data_updated = bids_data.get("updatedAt")
    manifest_bids_updated = manifest["layers"]["bids"].get("updatedAt")
    if not parse_iso_date(bids_data_updated):
        errors.append(f"bids: invalid or missing updatedAt {bids_data_updated!r}")
    else:
        layer_updated_dates.append(bids_data_updated)
    if not parse_iso_date(manifest_bids_updated):
        errors.append(f"manifest.layers.bids: invalid or missing updatedAt {manifest_bids_updated!r}")
    elif parse_iso_date(bids_data_updated) and bids_data_updated != manifest_bids_updated:
        errors.append(
            f"bids: updatedAt ({bids_data_updated!r}) != manifest.layers.bids.updatedAt ({manifest_bids_updated!r})"
        )
    bids_reconciled_raw = bids_data.get("reconciledAt")
    if bids_reconciled_raw is not None:
        rec_date = parse_iso_date(bids_reconciled_raw)
        upd_date = parse_iso_date(bids_data_updated)
        if not rec_date:
            errors.append(f"bids: invalid reconciledAt {bids_reconciled_raw!r}")
        elif upd_date and rec_date > upd_date:
            warnings.append(
                f"bids: reconciledAt ({bids_reconciled_raw}) > updatedAt ({bids_data_updated}): "
                "bids.updatedAt を同期してください"
            )

    index = load(root / "data" / "council" / "index.json")
    items = index["items"]
    declared = manifest["layers"]["council"]["count"]
    if len(items) != declared:
        errors.append(f"council index: manifest {declared} != actual {len(items)}")
    idx_updated = index.get("updatedAt")
    manifest_council_updated = manifest["layers"]["council"].get("updatedAt")
    if not parse_iso_date(idx_updated):
        errors.append(f"council index: invalid or missing updatedAt {idx_updated!r}")
    else:
        layer_updated_dates.append(idx_updated)
    if parse_iso_date(manifest_generated_at) and layer_updated_dates:
        expected_gen = max(layer_updated_dates)
        if manifest_generated_at != expected_gen:
            errors.append(
                f"manifest: generatedAt ({manifest_generated_at!r}) != max(layer.updatedAt) ({expected_gen!r})"
            )
    if not parse_iso_date(manifest_council_updated):
        errors.append(f"manifest.layers.council: invalid or missing updatedAt {manifest_council_updated!r}")
    elif parse_iso_date(idx_updated) and idx_updated != manifest_council_updated:
        errors.append(
            f"council index: updatedAt ({idx_updated!r}) != manifest.layers.council.updatedAt ({manifest_council_updated!r})"
        )
    if index["counts"]["total"] != len(items):
        errors.append("council index counts.total mismatch")

    seen_index_ids = set()
    dup_index_ids = set()
    for item in items:
        iid = item.get("id")
        if not isinstance(iid, str) or not iid.strip():
            errors.append(f"index: missing or invalid id {iid!r}")
        elif iid in seen_index_ids:
            dup_index_ids.add(iid)
        else:
            seen_index_ids.add(iid)
        extra = set(item) - set(INDEX_FIELDS)
        if extra:
            errors.append(f"index {iid}: non-allowlisted fields {extra}")
        if item.get("status") not in STATUSES:
            errors.append(f"index {iid}: bad status {item.get('status')!r}")
        if item.get("cityId") not in VALID_CITY_IDS:
            errors.append(f"index {iid}: invalid cityId {item.get('cityId')!r}")
        sk = item.get("sessionKey")
        if not isinstance(sk, str) or not SESSION_KEY_RE.match(sk):
            errors.append(f"index {iid}: invalid sessionKey {sk!r}")
        pbucket = item.get("progressBucket")
        if pbucket not in VALID_PROGRESS_BUCKETS:
            errors.append(f"index {iid}: invalid progressBucket {pbucket!r}")
        closed = item.get("closed")
        if closed not in (None, "withdrawn"):
            errors.append(f"index {iid}: invalid closed value {closed!r}")
        pfields = item.get("pascoFields")
        if pfields is not None:
            if not isinstance(pfields, list):
                errors.append(f"index {iid}: pascoFields must be a list")
            else:
                for pf in pfields:
                    if pf not in VALID_PASCO_FIELDS:
                        errors.append(f"index {iid}: invalid pascoField {pf!r}")
        if closed == "withdrawn":
            if item.get("progress") != "未確認" or pbucket != "未確認":
                errors.append(
                    f"index {iid}: withdrawn item must have progress='未確認' and progressBucket='未確認' "
                    f"(got progress={item.get('progress')!r}, progressBucket={pbucket!r})"
                )
    if dup_index_ids:
        errors.append(f"duplicate council ids in index: {sorted(dup_index_ids)}")

    # Recompute counts from index items and check index.counts & manifest.layers.council
    actual_by_status = dict(collections.Counter(i.get("status") for i in items))
    city_keys = [c["cityId"] for c in index.get("cities") or [] if isinstance(c, dict) and c.get("cityId")]
    actual_by_city = {cid: sum(1 for i in items if i.get("cityId") == cid) for cid in city_keys}
    actual_by_session = dict(sorted(collections.Counter(i.get("sessionKey") for i in items).items()))
    if index["counts"].get("byStatus") != actual_by_status:
        errors.append(
            f"council index counts.byStatus ({index['counts'].get('byStatus')!r}) != actual ({actual_by_status!r})"
        )
    if index["counts"].get("byCity") != actual_by_city:
        errors.append(
            f"council index counts.byCity ({index['counts'].get('byCity')!r}) != actual ({actual_by_city!r})"
        )
    if index["counts"].get("bySessionKey") != actual_by_session:
        errors.append(
            f"council index counts.bySessionKey ({index['counts'].get('bySessionKey')!r}) != actual ({actual_by_session!r})"
        )
    mc = manifest["layers"]["council"]
    if mc.get("byStatus") is not None and mc.get("byStatus") != actual_by_status:
        errors.append(f"manifest.layers.council.byStatus ({mc.get('byStatus')!r}) != actual ({actual_by_status!r})")
    if mc.get("byCity") is not None and mc.get("byCity") != actual_by_city:
        errors.append(f"manifest.layers.council.byCity ({mc.get('byCity')!r}) != actual ({actual_by_city!r})")
    if mc.get("bySessionKey") is not None and mc.get("bySessionKey") != actual_by_session:
        errors.append(
            f"manifest.layers.council.bySessionKey ({mc.get('bySessionKey')!r}) != actual ({actual_by_session!r})"
        )

    council_by_id = {it["id"]: it for it in items if isinstance(it.get("id"), str)}
    detail_total = 0
    council_detail_by_id = {}
    dup_detail_ids = set()
    legacy_detail_ids = set()
    for city in index["cities"]:
        city_id = city["cityId"]
        payload = load(root / "data" / "council" / f"{city_id}.json")
        if payload.get("cityId") != city_id:
            errors.append(f"council/{city_id}: payload cityId ({payload.get('cityId')!r}) != {city_id!r}")
        is_delta = is_delta_city_payload(payload)
        if root.resolve() == ROOT.resolve() and not is_delta:
            errors.append(
                f"council/{city_id}: expected delta format (format='delta', schemaVersion={COUNCIL_DETAIL_SCHEMA_VERSION})"
            )
        if is_delta and payload.get("schemaVersion") != COUNCIL_DETAIL_SCHEMA_VERSION:
            errors.append(
                f"council/{city_id}: schemaVersion ({payload.get('schemaVersion')!r}) != {COUNCIL_DETAIL_SCHEMA_VERSION}"
            )
        p_items = payload.get("items") or []
        detail_total += len(p_items)
        merged_city_items = []
        for raw_item in p_items:
            iid = raw_item.get("id")
            if not isinstance(iid, str) or not iid.strip():
                errors.append(f"council/{city_id}: missing or invalid id {iid!r}")
                continue
            idx_it = council_by_id.get(iid)
            if is_delta:
                extra = set(raw_item) - set(DETAIL_FIELDS)
                if extra:
                    errors.append(f"{city_id} {iid}: leaked or duplicated fields {extra}")
                if idx_it is not None and idx_it.get("cityId") != city_id:
                    errors.append(
                        f"council/{city_id} {iid}: index cityId ({idx_it.get('cityId')!r}) != {city_id!r}"
                    )
                item = merge_council_item(idx_it, raw_item)
            else:
                legacy_detail_ids.add(iid)
                extra = set(raw_item) - set(PUBLIC_FIELDS)
                if extra:
                    errors.append(f"{city_id} {iid}: leaked fields {extra}")
                item = raw_item
                if item.get("cityId") != city_id:
                    errors.append(f"council/{city_id} {iid}: item cityId ({item.get('cityId')!r}) != {city_id!r}")
                if item.get("status") not in STATUSES:
                    errors.append(f"council/{city_id} {iid}: bad status {item.get('status')!r}")
                sk = item.get("sessionKey")
                if not isinstance(sk, str) or not SESSION_KEY_RE.match(sk):
                    errors.append(f"council/{city_id} {iid}: invalid sessionKey {sk!r}")
                pbucket = item.get("progressBucket")
                if pbucket not in VALID_PROGRESS_BUCKETS:
                    errors.append(f"council/{city_id} {iid}: invalid progressBucket {pbucket!r}")
                closed = item.get("closed")
                if closed not in (None, "withdrawn"):
                    errors.append(f"council/{city_id} {iid}: invalid closed value {closed!r}")
                pfields = item.get("pascoFields")
                if pfields is not None:
                    if not isinstance(pfields, list):
                        errors.append(f"council/{city_id} {iid}: pascoFields must be a list")
                    else:
                        for pf in pfields:
                            if pf not in VALID_PASCO_FIELDS:
                                errors.append(f"council/{city_id} {iid}: invalid pascoField {pf!r}")
                if closed == "withdrawn":
                    if item.get("progress") != "未確認" or pbucket != "未確認":
                        errors.append(
                            f"council/{city_id} {iid}: withdrawn item must have progress='未確認' and progressBucket='未確認' "
                            f"(got progress={item.get('progress')!r}, progressBucket={pbucket!r})"
                        )
            if iid in council_detail_by_id:
                dup_detail_ids.add(iid)
            else:
                council_detail_by_id[iid] = item
                merged_city_items.append(item)
            url = raw_item.get("officialUrl")
            if not url:
                errors.append(f"{city_id} {iid}: no officialUrl")
            elif not is_valid_http_url(url):
                errors.append(f"council/{city_id} {iid}: invalid officialUrl {url!r}")
            sources = raw_item.get("sources")
            _check_sources_urls(sources, f"council/{city_id} {iid}", errors)
            if isinstance(sources, list):
                for s_idx, src in enumerate(sources):
                    if isinstance(src, dict) and src.get("kind") is not None:
                        if src.get("kind") not in VALID_COUNCIL_SOURCE_KINDS:
                            errors.append(
                                f"council/{city_id} {iid}.sources[{s_idx}]: invalid kind {src.get('kind')!r}"
                            )
            # A-09: confirmed quality gate
            if item.get("status") == "confirmed":
                ans_sum = str(item.get("answerSummary") or "").strip()
                if not ans_sum or ans_sum == "未確認":
                    errors.append(
                        f"council/{city_id} {iid}: confirmed item must have substantive answerSummary (got {ans_sum!r})"
                    )
                url_str = str(url or "")
                url_spec = classify_url_specificity(url_str, "council", item=item) if is_valid_http_url(url_str) else "none"
                if "g07_shitsumon.asp" in url_str.lower() or url_spec == "portal":
                    errors.append(
                        f"council/{city_id} {iid}: confirmed item must not use question-list/portal officialUrl ({url_str!r})"
                    )
                if (
                    isinstance(sources, list)
                    and len(sources) > 0
                    and all(isinstance(s, dict) and s.get("kind") == "question_notice" for s in sources)
                    and "g07_shitsumonview" not in url_str.lower()
                    and not url_str.lower().endswith(".pdf")
                    and url_spec != "direct"
                ):
                    errors.append(
                        f"council/{city_id} {iid}: confirmed item has only question_notice sources without direct answer URL"
                    )
        p_counts = payload.get("counts")
        if isinstance(p_counts, dict):
            if p_counts.get("total") != len(p_items):
                errors.append(f"council/{city_id}: counts.total ({p_counts.get('total')!r}) != actual ({len(p_items)})")
            c_by_status = dict(collections.Counter(i.get("status") for i in merged_city_items))
            c_by_session = dict(sorted(collections.Counter(i.get("sessionKey") for i in merged_city_items).items()))
            if p_counts.get("byStatus") != c_by_status:
                errors.append(
                    f"council/{city_id}: counts.byStatus ({p_counts.get('byStatus')!r}) != actual ({c_by_status!r})"
                )
            if p_counts.get("bySessionKey") != c_by_session:
                errors.append(
                    f"council/{city_id}: counts.bySessionKey ({p_counts.get('bySessionKey')!r}) != actual ({c_by_session!r})"
                )
    if dup_detail_ids:
        errors.append(f"duplicate council ids in details: {sorted(dup_detail_ids)}")
    if detail_total != len(items):
        errors.append(f"council detail total {detail_total} != index {len(items)}")

    only_in_index = sorted(set(council_by_id) - set(council_detail_by_id))
    only_in_detail = sorted(set(council_detail_by_id) - set(council_by_id))
    if only_in_index:
        errors.append(f"council index/detail mismatch: only in index {only_in_index[:10]}")
    if only_in_detail:
        errors.append(f"council index/detail mismatch: only in detail {only_in_detail[:10]}")
    for iid in sorted(set(council_by_id) & legacy_detail_ids):
        idx_it = council_by_id[iid]
        det_it = council_detail_by_id[iid]
        for fk in INDEX_FIELDS:
            if idx_it.get(fk) != det_it.get(fk):
                errors.append(
                    f"council index/detail drift {iid}.{fk}: index={idx_it.get(fk)!r} != detail={det_it.get(fk)!r}"
                )

    # All-layer URL validation (plans, budgets, bids, proposals)
    plans_by_city = {}
    for idx, p in enumerate(layers["plans"].get("items", [])):
        cid = p.get("cityId")
        if cid not in VALID_CITY_IDS:
            errors.append(f"plans[{idx}]: invalid or missing cityId {cid!r}")
            cid = str(cid or f"idx_{idx}")
        elif cid in plans_by_city:
            errors.append(f"plans/{cid}: duplicate cityId")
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
    for idx, b in enumerate(layers["budgets"].get("items", [])):
        cid = b.get("cityId")
        if cid not in VALID_CITY_IDS:
            errors.append(f"budgets[{idx}]: invalid or missing cityId {cid!r}")
            cid = str(cid or f"idx_{idx}")
        elif cid in budgets_by_city:
            errors.append(f"budgets/{cid}: duplicate cityId")
        budgets_by_city[cid] = b
        fy = b.get("fiscalYear")
        if not isinstance(fy, str) or not FISCAL_YEAR_RE.match(fy):
            errors.append(f"budgets/{cid}: fiscalYear must be 4-digit string (e.g. '2026'), got {fy!r}")
        if b.get("status") is not None:
            if b.get("status") not in VALID_BUDGET_STATUSES:
                errors.append(f"budgets/{cid}: invalid status {b.get('status')!r}")
        elif root.resolve() == ROOT.resolve():
            errors.append(f"budgets/{cid}: missing required status")
        b_city_upd = b.get("updatedAt")
        if b_city_upd is not None:
            if not parse_iso_date(b_city_upd):
                errors.append(f"budgets/{cid}: invalid updatedAt {b_city_upd!r}")
        elif root.resolve() == ROOT.resolve():
            errors.append(f"budgets/{cid}: missing required per-city updatedAt")
        archives = b.get("archives")
        seen_city_fys = {fy} if isinstance(fy, str) and FISCAL_YEAR_RE.match(fy) else set()
        if archives is not None:
            if not isinstance(archives, list):
                errors.append(f"budgets/{cid}: archives must be a list")
            else:
                for a_idx, arch in enumerate(archives):
                    actx = f"budgets/{cid}.archives[{a_idx}]"
                    if not isinstance(arch, dict):
                        errors.append(f"{actx}: must be an object")
                        continue
                    a_fy = arch.get("fiscalYear")
                    if not isinstance(a_fy, str) or not FISCAL_YEAR_RE.match(a_fy):
                        errors.append(f"{actx}: fiscalYear must be 4-digit string, got {a_fy!r}")
                    elif a_fy in seen_city_fys:
                        errors.append(f"{actx}: duplicate fiscalYear {a_fy!r} in city {cid}")
                    else:
                        seen_city_fys.add(a_fy)
                    if arch.get("status") not in VALID_BUDGET_STATUSES:
                        errors.append(f"{actx}: invalid status {arch.get('status')!r}")
                    if not isinstance(arch.get("title"), str) or not arch.get("title").strip():
                        errors.append(f"{actx}: title must be a non-empty string")
                    if not isinstance(arch.get("amount"), str):
                        errors.append(f"{actx}: amount must be a string")
                    if arch.get("updatedAt") is not None and not parse_iso_date(arch.get("updatedAt")):
                        errors.append(f"{actx}: invalid updatedAt {arch.get('updatedAt')!r}")
                    if arch.get("officialUrl") and not is_valid_http_url(arch.get("officialUrl")):
                        errors.append(f"{actx}: invalid officialUrl {arch.get('officialUrl')!r}")
                    if not isinstance(arch.get("sources"), list):
                        errors.append(f"{actx}: sources must be a list")
                    else:
                        _check_sources_urls(arch.get("sources"), actx, errors)
                        for s_idx, src in enumerate(arch.get("sources") or []):
                            if isinstance(src, dict) and src.get("pdfTextStatus") is not None:
                                if src.get("pdfTextStatus") not in VALID_PDF_TEXT_STATUSES:
                                    errors.append(
                                        f"{actx}.sources[{s_idx}]: invalid pdfTextStatus {src.get('pdfTextStatus')!r}"
                                    )
                    if not isinstance(arch.get("items"), list):
                        errors.append(f"{actx}: items must be a list")
                    a_note = str(arch.get("note") or "")
                    for tok in FORBIDDEN_LEGACY_NOTE_TOKENS:
                        if tok in a_note:
                            errors.append(f"{actx}: note contains legacy internal token {tok!r}")
        if b.get("officialUrl") and not is_valid_http_url(b.get("officialUrl")):
            errors.append(f"budgets/{cid}: invalid officialUrl {b.get('officialUrl')!r}")
        _check_sources_urls(b.get("sources"), f"budgets/{cid}", errors)
        for s_idx, src in enumerate(b.get("sources") or []):
            if isinstance(src, dict) and src.get("pdfTextStatus") is not None:
                if src.get("pdfTextStatus") not in VALID_PDF_TEXT_STATUSES:
                    errors.append(
                        f"budgets/{cid}.sources[{s_idx}]: invalid pdfTextStatus {src.get('pdfTextStatus')!r}"
                    )
        b_note = str(b.get("note") or "")
        for tok in FORBIDDEN_LEGACY_NOTE_TOKENS:
            if tok in b_note:
                errors.append(f"budgets/{cid}: note contains legacy internal token {tok!r}")

    bids_by_rkey, bids_by_cno_list = build_bid_lookup(layers["bids"].get("items", []))
    seen_bid_rkeys = set()
    seen_city_cat_cno = set()
    for idx, b in enumerate(layers["bids"].get("items", [])):
        cno = b.get("controlNo")
        rkey = b.get("recordKey")
        b_city = b.get("cityId")
        cat = b.get("category")
        ctx = f"bids/{rkey or cno}" if (isinstance(rkey, str) and rkey.strip()) or (isinstance(cno, str) and cno.strip()) else f"bids[{idx}]"
        if not isinstance(cno, str) or not cno.strip() or cno != cno.strip():
            errors.append(f"{ctx}: invalid or missing controlNo {cno!r}")

        if not isinstance(rkey, str) or not rkey.strip():
            errors.append(f"{ctx}: invalid or missing recordKey {rkey!r}")
        elif rkey in seen_bid_rkeys:
            errors.append(f"{ctx}: duplicate recordKey {rkey!r}")
        else:
            seen_bid_rkeys.add(rkey)

        if b_city not in VALID_CITY_IDS:
            errors.append(f"{ctx}: invalid or missing cityId {b_city!r}")

        # A-14: controlNo uniqueness is scoped to (cityId, category, controlNo); recordKey is globally unique
        if isinstance(cno, str) and cno.strip() and b_city in VALID_CITY_IDS and cat in VALID_BID_CATEGORIES:
            scoped_key = (b_city, cat, cno)
            if scoped_key in seen_city_cat_cno:
                errors.append(f"{ctx}: duplicate controlNo {cno!r} in ({b_city}, {cat})")
            else:
                seen_city_cat_cno.add(scoped_key)

        a_basis = b.get("amountBasis")
        if a_basis not in VALID_BID_AMOUNT_BASES:
            errors.append(
                f"{ctx}: amountBasis must be one of {sorted(VALID_BID_AMOUNT_BASES)}, got {a_basis!r}"
            )
        amt = b.get("amount")
        if amt is None:
            if a_basis != "unknown":
                errors.append(f"{ctx}: amount is null but amountBasis={a_basis!r}")
        elif isinstance(amt, bool) or not isinstance(amt, (int, float)) or amt < 0:
            errors.append(f"{ctx}: amount must be non-negative number, got {amt!r}")

        # A-08: amountBasis <-> priceBasis contradiction check
        pb_text = str(b.get("priceBasis") or "")
        if a_basis == "total":
            for bad_tok in ("総額ではない", "単価契約", "月額", "単価/月額混在注意"):
                if bad_tok in pb_text:
                    errors.append(
                        f"{ctx}: amountBasis='total' contradicts priceBasis containing {bad_tok!r} ({pb_text!r})"
                    )
                    break
        elif a_basis == "monthly" and "単価契約" in pb_text and "月額" not in pb_text:
            errors.append(f"{ctx}: amountBasis='monthly' contradicts priceBasis {pb_text!r}")
        elif a_basis == "unit" and "月額" in pb_text and "単価" not in pb_text:
            errors.append(f"{ctx}: amountBasis='unit' contradicts priceBasis {pb_text!r}")

        # A-08: winnerCorpNo must be null or non-empty string (empty string forbidden)
        if "winnerCorpNo" in b and b["winnerCorpNo"] is not None:
            wc = b["winnerCorpNo"]
            if not isinstance(wc, str) or not wc.strip() or wc != wc.strip():
                errors.append(f"{ctx}: winnerCorpNo must be null or non-empty trimmed string, got {wc!r}")

        # A-08: participants & participantsIncomplete structural validation
        pts = b.get("participants")
        if pts is not None:
            if not isinstance(pts, list):
                errors.append(f"{ctx}: participants must be a list")
            else:
                winner_count = 0
                has_is_winner = False
                for p_idx, pt in enumerate(pts):
                    pctx = f"{ctx}.participants[{p_idx}]"
                    if not isinstance(pt, dict):
                        errors.append(f"{pctx}: must be an object")
                        continue
                    pname = pt.get("name")
                    if not isinstance(pname, str) or not pname.strip():
                        errors.append(f"{pctx}: name must be a non-empty string, got {pname!r}")
                    if "isWinner" in pt:
                        has_is_winner = True
                        if not isinstance(pt["isWinner"], bool):
                            errors.append(f"{pctx}: isWinner must be boolean, got {pt['isWinner']!r}")
                        elif pt["isWinner"] is True:
                            winner_count += 1
                    pamt = pt.get("amount")
                    if pamt is not None and (isinstance(pamt, bool) or not isinstance(pamt, (int, float)) or pamt < 0):
                        errors.append(f"{pctx}: amount must be null or non-negative number, got {pamt!r}")
                if len(pts) > 0 and (has_is_winner or root.resolve() == ROOT.resolve()) and winner_count != 1:
                    errors.append(f"{ctx}: participants must contain exactly 1 isWinner=true entry, got {winner_count}")
        if "participantsIncomplete" in b and b["participantsIncomplete"] is not None:
            if not isinstance(b["participantsIncomplete"], bool):
                errors.append(f"{ctx}: participantsIncomplete must be boolean, got {b['participantsIncomplete']!r}")

        # A-08: optional structured taxType and estimatedPrice
        if "taxType" in b and b["taxType"] is not None and b["taxType"] not in VALID_BID_TAX_TYPES:
            errors.append(f"{ctx}: invalid taxType {b['taxType']!r} (expected one of {sorted(VALID_BID_TAX_TYPES)})")
        if "estimatedPrice" in b and b["estimatedPrice"] is not None:
            ep = b["estimatedPrice"]
            if isinstance(ep, bool) or not isinstance(ep, (int, float)) or ep < 0:
                errors.append(f"{ctx}: estimatedPrice must be null or non-negative number, got {ep!r}")

        if not parse_iso_date(b.get("openDate")):
            errors.append(f"{ctx}: invalid or missing openDate {b.get('openDate')!r}")

        cat = b.get("category")
        if cat not in VALID_BID_CATEGORIES:
            errors.append(f"{ctx}: invalid category {cat!r}")
        c_status = b.get("contractStatus")
        if c_status not in VALID_BID_CONTRACT_STATUSES:
            errors.append(f"{ctx}: invalid contractStatus {c_status!r}")
        dl_status = b.get("directLinkStatus")
        if dl_status not in VALID_BID_DIRECT_LINK_STATUSES:
            errors.append(f"{ctx}: invalid directLinkStatus {dl_status!r}")
        v_status = b.get("verificationStatus")
        if v_status not in VALID_BID_VERIFICATION_STATUSES:
            errors.append(f"{ctx}: invalid verificationStatus {v_status!r}")

        b_url = b.get("officialUrl")
        if not is_valid_http_url(b_url):
            errors.append(f"{ctx}: invalid or missing officialUrl {b_url!r}")
        else:
            for utok in FORBIDDEN_BID_URL_TOKENS:
                if utok in b_url:
                    errors.append(f"{ctx}: officialUrl must not use unreachable action URL token {utok!r}")
        b_vn = str(b.get("verificationNote") or "")
        for tok in FORBIDDEN_LEGACY_NOTE_TOKENS:
            if tok in b_vn:
                errors.append(f"{ctx}: verificationNote contains legacy internal token {tok!r}")
        _check_sources_urls(b.get("sources"), ctx, errors)
        # A-06: sources[] direct link vs directLinkStatus='portal_only' consistency
        if dl_status == "portal_only" and isinstance(b.get("sources"), list):
            for s in b["sources"]:
                if (
                    isinstance(s, dict)
                    and s.get("specificity") == "direct"
                    and is_valid_http_url(s.get("url"))
                ):
                    errors.append(
                        f"{ctx}: sources[] has direct link {s.get('url')!r} but directLinkStatus is 'portal_only'"
                    )
                    break
    # A-13: strict validation for bids.exceptions[] and separated bids.deletedRecords[]
    bid_exceptions = layers["bids"].get("exceptions", [])
    if not isinstance(bid_exceptions, list):
        errors.append("bids.exceptions: must be a list")
    else:
        for idx, ex in enumerate(bid_exceptions):
            ctx = f"bids.exceptions[{idx}]"
            if not isinstance(ex, dict):
                errors.append(f"{ctx}: must be an object")
                continue
            st = ex.get("status")
            if st == "DELETED":
                errors.append(
                    f"{ctx}: status='DELETED' must be stored in bids.deletedRecords[], not bids.exceptions[]"
                )
            elif st not in VALID_BID_EXCEPTION_STATUSES:
                errors.append(
                    f"{ctx}: invalid status {st!r} (expected one of {sorted(VALID_BID_EXCEPTION_STATUSES)})"
                )
            if ex.get("cityId") not in VALID_CITY_IDS:
                errors.append(f"{ctx}: invalid cityId {ex.get('cityId')!r}")
            if ex.get("category") not in VALID_BID_CATEGORIES:
                errors.append(f"{ctx}: invalid category {ex.get('category')!r}")
            if not isinstance(ex.get("reason"), str) or not ex.get("reason").strip():
                errors.append(f"{ctx}: reason must be a non-empty string")
            ch = ex.get("channel")
            if ch not in VALID_BID_CHANNELS:
                errors.append(f"{ctx}: invalid channel {ch!r} (expected one of {sorted(VALID_BID_CHANNELS)})")
            chk_dt = parse_iso_date(ex.get("checkedAt"))
            if not chk_dt:
                errors.append(f"{ctx}: invalid or missing checkedAt {ex.get('checkedAt')!r}")
            ps_dt = parse_iso_date(ex.get("periodStart"))
            pe_dt = parse_iso_date(ex.get("periodEnd"))
            if not ps_dt:
                errors.append(f"{ctx}: invalid or missing periodStart {ex.get('periodStart')!r}")
            if not pe_dt:
                errors.append(f"{ctx}: invalid or missing periodEnd {ex.get('periodEnd')!r}")
            if ps_dt and pe_dt and ps_dt > pe_dt:
                errors.append(
                    f"{ctx}: periodStart ({ex.get('periodStart')}) > periodEnd ({ex.get('periodEnd')})"
                )
            if ex.get("sourceUrl") and not is_valid_http_url(ex.get("sourceUrl")):
                errors.append(f"{ctx}: invalid sourceUrl {ex.get('sourceUrl')!r}")

    bid_deleted = layers["bids"].get("deletedRecords")
    if bid_deleted is None:
        if root.resolve() == ROOT.resolve():
            errors.append("bids.deletedRecords: missing required list")
    elif not isinstance(bid_deleted, list):
        errors.append("bids.deletedRecords: must be a list")
    else:
        seen_del_rkeys = set()
        for idx, dr in enumerate(bid_deleted):
            ctx = f"bids.deletedRecords[{idx}]"
            if not isinstance(dr, dict):
                errors.append(f"{ctx}: must be an object")
                continue
            if dr.get("cityId") not in VALID_CITY_IDS:
                errors.append(f"{ctx}: invalid cityId {dr.get('cityId')!r}")
            if dr.get("category") not in VALID_BID_CATEGORIES:
                errors.append(f"{ctx}: invalid category {dr.get('category')!r}")
            rk = dr.get("recordKey")
            if not isinstance(rk, str) or not rk.strip():
                errors.append(f"{ctx}: invalid or missing recordKey {rk!r}")
            elif rk in seen_del_rkeys:
                errors.append(f"{ctx}: duplicate recordKey {rk!r}")
            else:
                seen_del_rkeys.add(rk)
                if rk in seen_bid_rkeys:
                    errors.append(f"{ctx}: deleted recordKey {rk!r} collides with active bids.items[]")
            if not isinstance(dr.get("title"), str) or not dr.get("title").strip():
                errors.append(f"{ctx}: title must be a non-empty string")
            if not parse_iso_date(dr.get("deletedAt")):
                errors.append(f"{ctx}: invalid or missing deletedAt {dr.get('deletedAt')!r}")
            if not isinstance(dr.get("reason"), str) or not dr.get("reason").strip():
                errors.append(f"{ctx}: reason must be a non-empty string")
            if dr.get("status") is not None and dr.get("status") != "DELETED":
                errors.append(f"{ctx}: status must be 'DELETED', got {dr.get('status')!r}")

    proposals_by_id = {}
    for idx, p in enumerate(layers["proposals"].get("items", [])):
        pid = p.get("id")
        if not isinstance(pid, str) or not pid.strip() or any(ch.isspace() for ch in pid):
            errors.append(f"proposals[{idx}]: invalid or missing id {pid!r}")
        elif pid in proposals_by_id:
            errors.append(f"proposals/{pid}: duplicate id")
        else:
            proposals_by_id[pid] = p

    # Ensure no bid is linked to both an already-ordered proposal and a non-ordered proposal
    bid_to_order_flags = {}
    for prop in layers["proposals"].get("items", []):
        ordered_flag = bool(prop.get("isAlreadyOrdered") or prop.get("aiState") == "ordered_follow")
        for bref in ((prop.get("evidenceRefs") or {}).get("bids") or []):
            if isinstance(bref, str) and bref:
                resolved_b = resolve_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=prop.get("cityId"))
                canon_key = get_bid_key(resolved_b) if resolved_b else bref
                bid_to_order_flags.setdefault(canon_key, []).append((prop.get("id"), ordered_flag))
    for bkey, entries in sorted(bid_to_order_flags.items()):
        flags = {flag for _, flag in entries}
        if True in flags and False in flags:
            pids_str = ", ".join(f"{pid}(ordered={flag})" for pid, flag in entries)
            errors.append(f"bids/{bkey}: linked to both ordered and non-ordered proposals: {pids_str}")

    # Budget items validation across current items[] + archives[].items[]
    budget_item_cities_by_proposal = {}
    budget_item_ids_by_proposal = {}
    budget_items_by_id = {}
    seen_budget_item_ids = set()

    def _validate_budget_items_list(cid, b_items, ctx_prefix):
        if not isinstance(b_items, list):
            return
        for idx, bit in enumerate(b_items):
            ctx = f"{ctx_prefix}[{idx}]"
            if not isinstance(bit, dict):
                errors.append(f"{ctx}: must be an object")
                continue
            bit_id = bit.get("id")
            if not isinstance(bit_id, str) or not BUDGET_ITEM_ID_RE.match(bit_id):
                errors.append(f"{ctx}: invalid or missing stable id {bit_id!r} (expected ^[a-z0-9_]+$)")
            elif bit_id in seen_budget_item_ids:
                errors.append(f"{ctx}: duplicate budget item id {bit_id!r}")
            else:
                seen_budget_item_ids.add(bit_id)
                budget_items_by_id[bit_id] = (cid, bit)
            if bit.get("sourceUrl") and not is_valid_http_url(bit.get("sourceUrl")):
                errors.append(f"{ctx}: invalid sourceUrl {bit.get('sourceUrl')!r}")
            # A-10: optional quote on budget items (<=40 chars)
            b_quote = bit.get("quote")
            if b_quote is not None:
                if not isinstance(b_quote, str):
                    errors.append(f"{ctx}: quote must be a string, got {b_quote!r}")
                elif len(b_quote) > 40:
                    errors.append(f"{ctx}: quote exceeds 40 chars ({len(b_quote)})")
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
                if isinstance(bit_id, str) and BUDGET_ITEM_ID_RE.match(bit_id):
                    budget_item_ids_by_proposal.setdefault(pid, set()).add(bit_id)

    for cid, b in budgets_by_city.items():
        _validate_budget_items_list(cid, b.get("items"), f"budgets/{cid}.items")
        for a_idx, arch in enumerate(b.get("archives") or []):
            if isinstance(arch, dict):
                _validate_budget_items_list(cid, arch.get("items"), f"budgets/{cid}.archives[{a_idx}].items")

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

    pk_path = root / DEFAULT_PRODUCT_KEYWORDS_REL
    pk_count = 0
    valid_product_ids = set()
    if pk_path.exists():
        pk_count = _validate_product_keywords(pk_path, errors)
        try:
            pk_data = load(pk_path)
            if isinstance(pk_data, dict) and isinstance(pk_data.get("items"), list):
                valid_product_ids = {
                    it.get("id").strip()
                    for it in pk_data["items"]
                    if isinstance(it, dict) and isinstance(it.get("id"), str) and it.get("id").strip()
                }
        except json.JSONDecodeError:
            valid_product_ids = set()
    elif root.resolve() == ROOT.resolve():
        errors.append(f"product-keywords file missing: {pk_path}")

    snap_path = root / DEFAULT_SNAPSHOTS_REL
    ext_snapshots_payload = None
    ext_snapshots_map = {}
    if snap_path.exists():
        try:
            ext_snapshots_payload = load(snap_path)
        except json.JSONDecodeError as exc:
            errors.append(f"proposal_source_snapshots: invalid JSON ({exc})")
        else:
            if not isinstance(ext_snapshots_payload, dict):
                errors.append("proposal_source_snapshots: root must be an object")
            else:
                if ext_snapshots_payload.get("schemaVersion") != 1:
                    errors.append(
                        f"proposal_source_snapshots: schemaVersion must be 1, got {ext_snapshots_payload.get('schemaVersion')!r}"
                    )
                if not parse_iso_date(ext_snapshots_payload.get("updatedAt")):
                    errors.append(
                        f"proposal_source_snapshots: updatedAt must be a valid ISO date, got {ext_snapshots_payload.get('updatedAt')!r}"
                    )
                raw_snaps = ext_snapshots_payload.get("snapshots")
                if not isinstance(raw_snaps, dict):
                    errors.append("proposal_source_snapshots: snapshots must be an object")
                else:
                    ext_snapshots_map = raw_snaps
                    unknown_pids = sorted(set(ext_snapshots_map) - set(proposals_by_id))
                    if unknown_pids:
                        errors.append(
                            f"proposal_source_snapshots: snapshots contains unknown proposalId(s): {unknown_pids[:10]}"
                        )
    elif root.resolve() == ROOT.resolve():
        errors.append(f"proposal_source_snapshots file missing: {snap_path}")

    snap_for_validation = {
        "plans": layers["plans"],
        "budgets": layers["budgets"],
        "bids": layers["bids"],
        "proposals": layers["proposals"],
        "council_index": index,
        "council_details": {},
        "proposal_source_snapshots": ext_snapshots_payload,
    }
    for c in index.get("cities") or []:
        cid = c.get("cityId")
        if cid:
            dp = root / "data" / "council" / f"{cid}.json"
            if dp.exists():
                snap_for_validation["council_details"][cid] = load(dp)
    snap_lookups = build_source_lookups(snap_for_validation)

    seen_check_q_ids = set()
    for prop in layers["proposals"].get("items", []):
        pid = prop.get("id", "?")
        pcity = prop.get("cityId")
        if pcity not in VALID_CITY_IDS:
            errors.append(f"proposals/{pid}: invalid or missing cityId {pcity!r}")
        ai_state = prop.get("aiState")
        if ai_state not in VALID_PROPOSAL_AI_STATES:
            errors.append(f"proposals/{pid}: invalid aiState {ai_state!r}")
        is_ordered = prop.get("isAlreadyOrdered")
        if not isinstance(is_ordered, bool):
            errors.append(f"proposals/{pid}: isAlreadyOrdered must be boolean, got {is_ordered!r}")
        elif ai_state in VALID_PROPOSAL_AI_STATES and is_ordered != (ai_state == "ordered_follow"):
            errors.append(
                f"proposals/{pid}: isAlreadyOrdered ({is_ordered}) != (aiState == 'ordered_follow') (aiState={ai_state!r})"
            )
        if not is_valid_http_url(prop.get("officialUrl")):
            errors.append(f"proposals/{pid}: invalid or missing officialUrl {prop.get('officialUrl')!r}")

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
                q_target = q_item.get("targetIssue")
                if not isinstance(q_target, str) or not q_target.strip():
                    errors.append(f"{q_ctx}: targetIssue must be a non-empty string")
                q_follow = q_item.get("followUp")
                if not isinstance(q_follow, str) or not q_follow.strip():
                    errors.append(f"{q_ctx}: followUp must be a non-empty string")
                q_pids = q_item.get("productIds")
                if not isinstance(q_pids, list) or not q_pids:
                    errors.append(f"{q_ctx}: productIds must be a non-empty list")
                else:
                    seen_q_pids = set()
                    for p_idx, raw_pid in enumerate(q_pids):
                        if not isinstance(raw_pid, str) or not raw_pid.strip() or raw_pid != raw_pid.strip():
                            errors.append(f"{q_ctx}.productIds[{p_idx}]: invalid productId {raw_pid!r}")
                        elif raw_pid in seen_q_pids:
                            errors.append(f"{q_ctx}.productIds[{p_idx}]: duplicate productId {raw_pid!r}")
                        else:
                            seen_q_pids.add(raw_pid)
                            if valid_product_ids and raw_pid not in valid_product_ids:
                                errors.append(f"{q_ctx}.productIds[{p_idx}]: unknown productId {raw_pid!r}")

        summary30 = prop.get("summary30")
        if not isinstance(summary30, str) or len(summary30.strip()) < 20:
            errors.append(f"proposals/{pid}: summary30 must be a string with at least 20 chars")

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

        full_visible_text = extract_proposal_visible_text(prop)
        for tok in FORBIDDEN_VISIBLE_TOKENS:
            if tok in full_visible_text:
                errors.append(f"proposals/{pid}: visible text contains forbidden internal token {tok!r}")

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

        for bref in refs.get("bids", []):
            if not isinstance(bref, str):
                continue
            bid = resolve_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=pcity)
            if not bid:
                if is_ambiguous_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=pcity):
                    errors.append(
                        f"proposals/{pid}: evidenceRefs.bids {bref!r} matches multiple bids; use recordKey"
                    )
                else:
                    errors.append(
                        f"proposals/{pid}: evidenceRefs.bids references missing recordKey/controlNo {bref!r}"
                    )
                continue
            if bid.get("cityId") != pcity:
                errors.append(
                    f"proposals/{pid}: evidenceRefs.bids {bref!r} cityId={bid.get('cityId')!r} != {pcity!r}"
                )
            if is_bid_flagged_unverified(bid):
                errors.append(
                    f"proposals/{pid}: evidenceRefs.bids references flagged/unverified bid {bref!r} "
                    f"(verificationStatus={bid.get('verificationStatus')!r}, flag={bid.get('dataQualityFlag')!r})"
                )
            elif bid.get("verificationStatus") == "UNVERIFIED":
                errors.append(
                    f"proposals/{pid}: evidenceRefs.bids references UNVERIFIED bid {bref!r} "
                    "(原票照合済みの入札のみ根拠紐付け可)"
                )
            bid_date = parse_iso_date(bid.get("openDate"))
            if proposals_updated and bid_date and proposals_updated < bid_date:
                warnings.append(
                    f"proposals/{pid}: proposals.updatedAt ({proposals_updated_raw}) < "
                    f"referenced bid {bref} openDate ({bid.get('openDate')})"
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

        ev_budget_set = set(refs.get("budgets", []))
        covered_budget_cities = set()
        for bref in refs.get("budgets", []):
            if not isinstance(bref, str):
                continue
            if bref in budget_items_by_id:
                item_cid, bit = budget_items_by_id[bref]
                if item_cid != pcity:
                    errors.append(f"proposals/{pid}: evidenceRefs.budgets item {bref!r} cityId={item_cid!r} != {pcity!r}")
                if pid not in (bit.get("proposalIds") or []):
                    errors.append(
                        f"proposals/{pid}: evidenceRefs.budgets includes item {bref!r} "
                        f"but budgets/{item_cid} item.proposalIds does not reference {pid!r}"
                    )
                covered_budget_cities.add(item_cid)
            else:
                if bref != pcity:
                    errors.append(f"proposals/{pid}: evidenceRefs.budgets {bref!r} cityId != {pcity!r}")
                if bref not in budgets_by_city:
                    errors.append(f"proposals/{pid}: evidenceRefs.budgets missing city {bref!r}")
                elif bref not in budget_item_cities_by_proposal.get(pid, set()):
                    errors.append(
                        f"proposals/{pid}: evidenceRefs.budgets includes {bref!r} "
                        f"but no budgets/{bref}.items[].proposalIds references {pid!r}"
                    )
                covered_budget_cities.add(bref)

        # Reverse bidirectional check: budgets (current + archives) items[].proposalIds -> proposals.evidenceRefs.budgets
        for item_cid in sorted(budget_item_cities_by_proposal.get(pid, set())):
            if item_cid not in ev_budget_set and item_cid not in covered_budget_cities:
                errors.append(
                    f"proposals/{pid}: budgets/{item_cid}.items[].proposalIds references {pid!r} "
                    f"but evidenceRefs.budgets does not include {item_cid!r}"
                )

        # Embedded bid control numbers in visible text must exist in bids and in evidenceRefs.bids
        visible_text = extract_proposal_visible_text(prop)
        ev_bid_set = set(refs.get("bids", []))
        for cno in extract_bid_control_nos(visible_text):
            matched_bids = bids_by_cno_list.get(cno) or []
            if not matched_bids:
                errors.append(f"proposals/{pid}: text references nonexistent bid controlNo {cno!r}")
            elif cno not in ev_bid_set and not any(b.get("recordKey") in ev_bid_set for b in matched_bids):
                errors.append(
                    f"proposals/{pid}: text references bid controlNo {cno!r} missing from evidenceRefs.bids"
                )

        # Per-proposal freshness warnings across all 4 referenced source layers vs lastVerifiedAt
        # (A-07: no indiscriminate file-level bids/council updatedAt WARN; A-04: per-city budget updatedAt)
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
            # 2. budgets (referenced city's per-city updatedAt, falling back to file-level updatedAt)
            seen_b_warn = set()
            for bref in refs.get("budgets", []):
                target_bcid = budget_items_by_id[bref][0] if bref in budget_items_by_id else bref
                if target_bcid in seen_b_warn:
                    continue
                seen_b_warn.add(target_bcid)
                b_obj = budgets_by_city.get(target_bcid)
                b_raw = (b_obj.get("updatedAt") if isinstance(b_obj, dict) else None) or budgets_updated_raw
                b_date = parse_iso_date(b_raw)
                if b_date and b_date > lv_date:
                    stale_reasons.append(f"参照予算 budgets/{target_bcid} ({b_raw})")
            # 3. bids (referenced bid openDate only; no global bids.updatedAt indiscriminate WARN)
            for bref in refs.get("bids", []):
                bid = resolve_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=pcity)
                bd = parse_iso_date(bid.get("openDate")) if bid else None
                if bd and bd > lv_date:
                    stale_reasons.append(f"bid {bref} openDate ({bid.get('openDate')})")
            # 4. council (referenced council retrievedAt only; no global council.updatedAt indiscriminate WARN)
            for cid in refs.get("councils", []):
                ci = council_detail_by_id.get(cid) or council_by_id.get(cid)
                ret = str(ci.get("retrievedAt") or "")[:10] if ci else ""
                cd = parse_iso_date(ret)
                if cd and cd > lv_date:
                    stale_reasons.append(f"council {cid} ({ret})")
            if stale_reasons:
                warnings.append(
                    f"proposals/{pid}: lastVerifiedAt ({last_verified}) 要再確認 — "
                    f"更新原典: {', '.join(stale_reasons)}"
                )

        # sourceSnapshot separation check & live hash drift warning
        if prop.get("sourceSnapshot") is not None:
            errors.append(
                f"proposals/{pid}: sourceSnapshot must be stored in state/proposal-source-snapshots.json, not data/proposals.json"
            )
        src_snap = ext_snapshots_map.get(pid) if snap_path.exists() else None
        if src_snap is None:
            if snap_path.exists() or root.resolve() == ROOT.resolve():
                errors.append(f"proposals/{pid}: missing required sourceSnapshot in state/proposal-source-snapshots.json")
        elif not isinstance(src_snap, dict):
            errors.append(f"proposals/{pid}: sourceSnapshot must be an object")
        else:
            if not parse_iso_date(src_snap.get("capturedAt")):
                errors.append(f"proposals/{pid}: sourceSnapshot.capturedAt must be a valid ISO date")
            for sl in SNAPSHOT_LAYERS:
                s_map = src_snap.get(sl)
                if not isinstance(s_map, dict):
                    errors.append(f"proposals/{pid}: sourceSnapshot.{sl} must be an object")
                    continue
                for sk, sv in s_map.items():
                    if not isinstance(sv, dict) or not SOURCE_HASH_RE.match(str(sv.get("hash") or "")):
                        errors.append(
                            f"proposals/{pid}: sourceSnapshot.{sl}.{sk}.hash must be 8-hex string"
                        )
            snap_drifts = diff_proposal_source_snapshot(
                prop, snap_for_validation, lookups=snap_lookups, include_captured_at=False
            )
            if snap_drifts:
                warnings.append(
                    f"proposals/{pid}: sourceSnapshot ドリフト {len(snap_drifts)}件 — "
                    + ", ".join(f"{d['layer']}:{d['sourceId']}({d['issue']})" for d in snap_drifts[:5])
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
    abolished_proposal_ids = set()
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
            if isinstance(ex.get("id"), str) and ex.get("id").strip():
                abolished_proposal_ids.add(ex["id"].strip())
            if ex.get("abolishedAt") and not parse_iso_date(ex.get("abolishedAt")):
                errors.append(f"{ctx}: abolishedAt must be ISO date")

    ledger_path = root / "state" / "collection-ledger.json"
    if ledger_path.exists():
        _validate_ledger(ledger_path, errors, council_index=index)

    queue_path = root / DEFAULT_REVIEW_QUEUE_REL
    if queue_path.exists():
        _validate_review_queue(queue_path, proposals_by_id, errors, abolished_ids=abolished_proposal_ids)
    summary_path = root / DEFAULT_REVIEW_SUMMARY_REL
    if summary_path.exists():
        rq_sum = load(summary_path)
        if not isinstance(rq_sum, dict) or rq_sum.get("schemaVersion") != 1:
            errors.append("review_summary: must be an object with schemaVersion=1")
        elif queue_path.exists():
            rq_full = load(queue_path)
            if rq_sum.get("summary") != rq_full.get("summary"):
                errors.append(
                    f"review_summary.summary ({rq_sum.get('summary')!r}) != review_queue.summary ({rq_full.get('summary')!r})"
                )
            expected_active = sorted(
                it.get("queueId")
                for it in (rq_full.get("items") or [])
                if isinstance(it, dict)
                and it.get("status") in ("open", "in_review")
                and isinstance(it.get("proposalId"), str)
                and it.get("proposalId").strip()
            )
            actual_active = sorted(
                it.get("queueId")
                for it in (rq_sum.get("items") or [])
                if isinstance(it, dict) and it.get("queueId")
            )
            if actual_active != expected_active:
                errors.append("review_summary.items does not match active proposal items in review_queue")

    active_expected_city_ids = list(city_keys)
    app_meta_path = root / APP_META_JSON_REL
    if app_meta_path.exists() or root.resolve() == ROOT.resolve():
        if not app_meta_path.exists():
            errors.append(f"app-meta config file missing: {app_meta_path}")
        else:
            try:
                am_data = json.loads(app_meta_path.read_text(encoding="utf-8"))
                for req_k in ("cities", "storageKeys", "planKeys", "urlSpecificity", "forbiddenVisibleTokens"):
                    if req_k not in am_data:
                        errors.append(f"app-meta.json missing required key: {req_k}")
                # A-12: validate optional region / tier / status onboarding metadata
                onboarding_ids = set()
                for c_idx, c_entry in enumerate(am_data.get("cities") or []):
                    if not isinstance(c_entry, dict):
                        errors.append(f"app-meta.json cities[{c_idx}]: must be an object")
                        continue
                    if "region" in c_entry and (not isinstance(c_entry["region"], str) or not c_entry["region"].strip()):
                        errors.append(f"app-meta.json cities[{c_idx}].region: must be a non-empty string")
                    pref_code = c_entry.get("prefectureCode")
                    if not isinstance(pref_code, str) or not re.fullmatch(r"\d{2}", pref_code):
                        errors.append(
                            f"app-meta.json cities[{c_idx}].prefectureCode: must be a 2-digit string, got {pref_code!r}"
                        )
                    pref_name = c_entry.get("prefectureName")
                    if not isinstance(pref_name, str) or not pref_name.strip():
                        errors.append(
                            f"app-meta.json cities[{c_idx}].prefectureName: must be a non-empty string"
                        )
                    muni_code = c_entry.get("municipalityCode")
                    if not isinstance(muni_code, str) or not re.fullmatch(r"\d{6}", muni_code):
                        errors.append(
                            f"app-meta.json cities[{c_idx}].municipalityCode: must be a 6-digit string, got {muni_code!r}"
                        )
                    elif isinstance(pref_code, str) and re.fullmatch(r"\d{2}", pref_code) and muni_code[:2] != pref_code:
                        errors.append(
                            f"app-meta.json cities[{c_idx}].municipalityCode: prefix {muni_code[:2]!r} does not match prefectureCode {pref_code!r}"
                        )
                    if "branchCode" not in c_entry or (
                        c_entry["branchCode"] is not None and not isinstance(c_entry["branchCode"], str)
                    ):
                        errors.append(
                            f"app-meta.json cities[{c_idx}].branchCode: must be null or string, got {c_entry.get('branchCode')!r}"
                        )
                    if "tier" in c_entry and c_entry["tier"] not in VALID_CITY_TIERS:
                        errors.append(
                            f"app-meta.json cities[{c_idx}].tier: invalid value {c_entry['tier']!r}"
                        )
                    if "status" in c_entry:
                        if c_entry["status"] not in VALID_CITY_STATUSES:
                            errors.append(
                                f"app-meta.json cities[{c_idx}].status: invalid value {c_entry['status']!r}"
                            )
                        elif c_entry["status"] == "onboarding" and c_entry.get("cityId"):
                            onboarding_ids.add(c_entry["cityId"])
                if onboarding_ids:
                    active_expected_city_ids = [cid for cid in city_keys if cid not in onboarding_ids]
                url_spec = am_data.get("urlSpecificity") or {}
                if url_spec.get("defaultFallback") == "direct":
                    errors.append("app-meta.json urlSpecificity.defaultFallback must not be 'direct'")
                am_js_path = root / APP_META_JS_REL
                if not am_js_path.exists():
                    errors.append(f"generated JS missing: {am_js_path} (run scripts/build_app_meta.py)")
                else:
                    res = build_app_meta(root=root, check_only=True)
                    if res["changed"]:
                        errors.append("assets/app-meta.js is out of sync with config/app-meta.json (run scripts/build_app_meta.py)")
            except (json.JSONDecodeError, OSError) as exc:
                errors.append(f"app-meta validation failed: {exc}")

    sources_path = root / DEFAULT_SOURCES_CONFIG_REL
    if sources_path.exists():
        _validate_sources_config(sources_path, errors, expected_city_ids=active_expected_city_ids)
    elif root.resolve() == ROOT.resolve():
        errors.append(f"sources config file missing: {sources_path}")

    gaps_path = root / DEFAULT_KNOWN_GAPS_REL
    if gaps_path.exists():
        _validate_known_gaps_config(gaps_path, errors)
    elif root.resolve() == ROOT.resolve():
        errors.append(f"known-gaps config file missing: {gaps_path}")

    sessions_path = root / DEFAULT_SESSIONS_CONFIG_REL
    if sessions_path.exists():
        _validate_sessions_config(sessions_path, errors)
    elif root.resolve() == ROOT.resolve():
        errors.append(f"sessions config file missing: {sessions_path}")

    if (root / "sw.js").exists():
        pwa_errors, pwa_warnings, _ = check_pwa_consistency(root)
        errors.extend(pwa_errors)
        warnings.extend(pwa_warnings)

    _validate_repo_hygiene(root, errors, strict_worktree=strict_worktree)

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
    atomic_write_json(out_path, payload, indent=1)


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Validate all public data layers and baseline.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--baseline", help="Path to baseline JSON (validation-baseline.json or manifest.json)")
    parser.add_argument("--no-baseline", action="store_true", help="Skip baseline comparison (debug only)")
    parser.add_argument("--update-baseline", action="store_true",
                        help="Update state/validation-baseline.json after passing non-baseline checks")
    parser.add_argument("--reason", default="", help="Reason required when using --update-baseline")
    parser.add_argument("--strict-worktree", action="store_true",
                        help="Fail if ignored stray report files or .cache/ exist in repo root")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = pathlib.Path(args.root)
    if args.update_baseline:
        if not args.reason.strip():
            print("FAIL: --update-baseline requires non-empty --reason", file=sys.stderr)
            return 2
        errors, warnings, summary = validate(
            root,
            baseline_path=args.baseline,
            check_baseline=False,
            strict_worktree=args.strict_worktree,
        )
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
        strict_worktree=args.strict_worktree,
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
