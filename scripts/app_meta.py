#!/usr/bin/env python3
"""Single-source-of-truth metadata loader and URL specificity classifier.

Loads ``config/app-meta.json`` once and exposes canonical constants shared by
all Python scripts (validate_data, build_council_data, export_brief_md,
analyze_impact, diff_report, build_ledger) and the JS generator
(build_app_meta.py).
"""
import json
import pathlib
import re
from urllib.parse import urlparse

ROOT = pathlib.Path(__file__).resolve().parent.parent
APP_META_REL = pathlib.Path("config") / "app-meta.json"
VALID_SPECIFICITY_CODES = ("direct", "list", "portal")


def load_app_meta(root=ROOT):
    path = pathlib.Path(root) / APP_META_REL
    with path.open("r", encoding="utf-8") as fp:
        return json.load(fp)


APP_META = load_app_meta(ROOT)

CITIES = [(c["cityId"], c["name"]) for c in APP_META["cities"]]
CITY_NAMES = dict(CITIES)
CITY_IDS = [cid for cid, _ in CITIES]
VALID_CITY_IDS = set(CITY_IDS)
CITY_REGIONS = {c["cityId"]: c.get("region") for c in APP_META["cities"] if c.get("region")}
VALID_CITY_TIERS = set(APP_META.get("validCityTiers") or ["core", "standard", "watch"])
VALID_CITY_STATUSES = set(APP_META.get("validCityStatuses") or ["active", "onboarding"])
ACTIVE_CITIES = [
    (c["cityId"], c["name"])
    for c in APP_META["cities"]
    if c.get("status", "active") == "active"
]
ACTIVE_CITY_IDS = {cid for cid, _ in ACTIVE_CITIES}
ONBOARDING_CITY_IDS = {
    c["cityId"]
    for c in APP_META["cities"]
    if c.get("status", "active") == "onboarding"
}

STORAGE_KEYS = dict(APP_META["storageKeys"])
REQUIRED_SOURCE_LAYER_KEYS = tuple(APP_META["requiredSourceLayerKeys"])
PLAN_KEYS = tuple(APP_META["planKeys"])
PLAN_KEY_LABELS = dict(APP_META["planKeyLabels"])

COUNCIL_STATUS_ORDER = tuple(APP_META["councilStatusOrder"])
COUNCIL_STATUSES = set(COUNCIL_STATUS_ORDER)
COUNCIL_STATUS_LABELS = {
    k: v.get("mdLabel") or v["label"]
    for k, v in APP_META["councilStatusMeta"].items()
}
POLICY_STATUS_LABELS = {
    k: v["label"] for k, v in APP_META["policyStatusMeta"].items()
}
BUDGET_STATUS_LABELS = {
    k: v["label"] for k, v in APP_META["budgetStatusMeta"].items()
}
VALID_PROPOSAL_AI_STATES = set(APP_META["proposalStateMeta"].keys())
VALID_CONFIDENCE_LEVELS = set(APP_META["confidenceMeta"].keys())
VALID_PRODUCT_PRIORITIES = set(APP_META["productPriorityMeta"].keys())

AMOUNT_BASIS_LABELS = dict(APP_META["amountBasisLabels"])
AMOUNT_BASIS_FALLBACK = APP_META["amountBasisFallback"]
VALID_BID_AMOUNT_BASES = set(AMOUNT_BASIS_LABELS.keys())
CONTRACT_STATUS_LABELS = dict(APP_META["contractStatusLabels"])
EXCEPTION_STATUS_LABELS = dict(APP_META["exceptionStatusLabels"])
SPECIFICITY_LABELS = {
    k: v["label"] for k, v in APP_META["specificityMeta"].items()
}

VALID_PASCO_FIELDS = set(APP_META["pascoFields"])
PASCO_FIELD_ALIASES = dict(APP_META["pascoFieldAliases"])

BLOCKED_BID_VERIFICATION_STATUSES = set(APP_META["blockedBidVerificationStatuses"])
VALID_BID_CATEGORIES = set(APP_META["validBidCategories"])
VALID_BID_CONTRACT_STATUSES = set(APP_META["validBidContractStatuses"])
VALID_BID_DIRECT_LINK_STATUSES = set(APP_META["validBidDirectLinkStatuses"])
VALID_BID_VERIFICATION_STATUSES = set(APP_META["validBidVerificationStatuses"])
BID_VERIFICATION_STATUS_LABELS = {
    k: v["label"] for k, v in (APP_META.get("bidVerificationStatusMeta") or {}).items()
}
VALID_BID_TAX_TYPES = set(APP_META.get("validBidTaxTypes") or ["tax_excluded", "tax_included", "unknown"])
VALID_BID_CHANNELS = set(APP_META.get("validBidChannels") or ["ebid", "city_hp"])
BID_CHANNEL_LABELS = dict(APP_META.get("bidChannelLabels") or {"ebid": "県電子入札", "city_hp": "自治体公式HP"})
VALID_BID_EXCEPTION_STATUSES = set(APP_META.get("validBidExceptionStatuses") or ["UNKNOWN"])
VALID_PDF_TEXT_STATUSES = set(APP_META.get("validPdfTextStatuses") or ["text", "image_pdf", "split_unverified"])
VALID_COUNCIL_SOURCE_KINDS = set(APP_META["validCouncilSourceKinds"])
VALID_LEDGER_STATES = tuple(APP_META["validLedgerStates"])

FORBIDDEN_VISIBLE_TOKENS = tuple(APP_META["forbiddenVisibleTokens"])
FORBIDDEN_LEGACY_NOTE_TOKENS = tuple(APP_META["forbiddenLegacyNoteTokens"])
FORBIDDEN_BID_URL_TOKENS = tuple(APP_META["forbiddenBidUrlTokens"])
FORBIDDEN_DEBUG_TOKENS = tuple(APP_META["forbiddenDebugTokens"])

_DIRECT_PATH_REGEXES = [
    re.compile(pat, re.IGNORECASE)
    for pat in APP_META["urlSpecificity"]["directPathRegexes"]
]


def _safe_http_url(url):
    if not isinstance(url, str):
        return ""
    trimmed = url.strip()
    if not trimmed:
        return ""
    try:
        parsed = urlparse(trimmed)
    except ValueError:
        return ""
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return ""
    return trimmed


def _lookup_item_specificity(item, safe_url, layer, status_map):
    if not isinstance(item, dict):
        return None
    for src in item.get("sources") or []:
        if not isinstance(src, dict):
            continue
        if _safe_http_url(src.get("url")) == safe_url:
            spec = src.get("specificity")
            if spec in VALID_SPECIFICITY_CODES:
                return spec
    dls = item.get("directLinkStatus")
    if isinstance(dls, str) and dls in status_map:
        if layer == "bids" or _safe_http_url(item.get("officialUrl")) == safe_url:
            return status_map[dls]
    return None


def classify_url_specificity(
    url,
    layer,
    item=None,
    budget_items=None,
    bid_items=None,
    council_items=None,
    meta=None,
):
    """Classify URL specificity using data-side hints first, then app-meta rules.

    Priority:
      1. Explicit ``item.sources[].specificity`` (URL match) or
         ``item.directLinkStatus`` mapped via ``urlSpecificity.directLinkStatusMap``.
      2. Layer-level lookup across ``budget_items`` / ``bid_items`` / ``council_items``
         when ``item`` is not passed.
      3. Shared rules defined in ``config/app-meta.json`` ``urlSpecificity``.
      4. Safe fallback (``list``, never ``direct``) for unrecognized URLs.
    """
    safe = _safe_http_url(url)
    if not safe:
        return "none"

    cfg = (meta or APP_META)["urlSpecificity"]
    status_map = cfg.get("directLinkStatusMap") or {}
    path_regexes = (
        _DIRECT_PATH_REGEXES
        if meta is None
        else [re.compile(p, re.IGNORECASE) for p in cfg.get("directPathRegexes") or []]
    )

    # 1. Explicit item metadata (highest priority)
    spec = _lookup_item_specificity(item, safe, layer, status_map)
    if spec:
        return spec

    # 2. Layer-level data-side lookup when item is omitted
    if layer == "budgets" and budget_items:
        for b_obj in budget_items:
            if not isinstance(b_obj, dict):
                continue
            hit = _lookup_item_specificity(b_obj, safe, layer, status_map)
            if hit:
                return hit
            if _safe_http_url(b_obj.get("officialUrl")) == safe:
                return "list"
    elif layer == "bids" and bid_items:
        for b_obj in bid_items:
            if not isinstance(b_obj, dict):
                continue
            hit = _lookup_item_specificity(b_obj, safe, layer, status_map)
            if hit:
                return hit
    elif layer == "council" and council_items:
        for c_obj in council_items:
            if not isinstance(c_obj, dict):
                continue
            hit = _lookup_item_specificity(c_obj, safe, layer, status_map)
            if hit:
                return hit

    try:
        parsed = urlparse(safe)
    except ValueError:
        return "none"
    path = (parsed.path or "/").lower()
    host = (parsed.hostname or "").lower()
    full = safe.lower()

    # 3. Shared URL pattern rules from app-meta.json (legacy dead actions removed)
    if path in (cfg.get("portalExactPaths") or []):
        return "portal"
    for rule in cfg.get("portalPathContainsAndEndsWith") or []:
        needle = rule.get("contains") or ""
        endings = rule.get("endsWith") or []
        if needle and needle in path and any(path.endswith(e) for e in endings):
            return "portal"
    for suffix in cfg.get("portalPathSuffixes") or []:
        if path.endswith(suffix):
            return "portal"
    for tok in cfg.get("listFullContains") or []:
        if tok in full:
            return "list"
    for rx in path_regexes:
        if rx.search(path):
            return "direct"
    for tok in cfg.get("listPathContains") or []:
        if tok in path:
            return "list"

    # 4. Layer-specific rules & safe fallback
    if layer == "council":
        c_cfg = cfg.get("council") or {}
        if path in (c_cfg.get("portalExactPaths") or []):
            return "portal"
        for suffix in c_cfg.get("portalPathSuffixes") or []:
            if path.endswith(suffix):
                return "portal"
        for rule in c_cfg.get("directHostAndPathContains") or []:
            hs = (rule.get("hostSuffix") or "").lower()
            pcs = rule.get("pathContains") or []
            if hs and (host == hs or host.endswith("." + hs)):
                if any(pc in path for pc in pcs):
                    return "direct"
        for tok in c_cfg.get("directFullContains") or []:
            if tok in full:
                return "direct"
        for tok in c_cfg.get("directPathContains") or []:
            if tok in path:
                return "direct"
        return c_cfg.get("fallback") or "list"

    for suffix in cfg.get("directPathSuffixes") or []:
        if path.endswith(suffix):
            return "direct"
    return cfg.get("defaultFallback") or "list"
