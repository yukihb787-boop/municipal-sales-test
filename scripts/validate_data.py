#!/usr/bin/env python3
"""Validate every public data layer against the manifest.

Fails (exit 1) when counts disagree, council ids duplicate, a layer item
has a missing or invalid http/https URL, a status is outside the enum,
an internal field has leaked into the public council files, or proposal
evidenceRefs point to missing/unverified targets.

Emits non-fatal warnings when proposals.updatedAt lags behind bids.updatedAt
or behind a referenced bid's openDate.
"""
import datetime
import json
import pathlib
import re
import sys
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
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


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


def validate(root=ROOT):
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
    if detail_total != len(items):
        errors.append(f"council detail total {detail_total} != index {len(items)}")

    # All-layer URL validation (plans, budgets, bids, proposals)
    plans_by_city = {}
    for p in layers["plans"].get("items", []):
        cid = p.get("cityId", "?")
        plans_by_city[cid] = p
        if not is_valid_http_url(p.get("officialUrl")):
            errors.append(f"plans/{cid}: invalid or missing officialUrl {p.get('officialUrl')!r}")
        mp = p.get("mayorPolicy") or {}
        for field in ("url", "pdfUrl", "refCandidateUrl", "electionRefUrl"):
            val = mp.get(field)
            if val:
                if not is_valid_http_url(val):
                    errors.append(f"plans/{cid}.mayorPolicy.{field}: invalid http/https URL {val!r}")
        _check_sources_urls(mp.get("sources"), f"plans/{cid}.mayorPolicy", errors)
        for key in ("comprehensivePlan", "dxPlan"):
            sub = p.get(key) or {}
            if sub.get("url") and not is_valid_http_url(sub.get("url")):
                errors.append(f"plans/{cid}.{key}.url: invalid http/https URL {sub.get('url')!r}")
            _check_sources_urls(sub.get("sources"), f"plans/{cid}.{key}", errors)

    budgets_by_city = {}
    for b in layers["budgets"].get("items", []):
        cid = b.get("cityId", "?")
        budgets_by_city[cid] = b
        if b.get("officialUrl") and not is_valid_http_url(b.get("officialUrl")):
            errors.append(f"budgets/{cid}: invalid officialUrl {b.get('officialUrl')!r}")
        _check_sources_urls(b.get("sources"), f"budgets/{cid}", errors)

    bids_by_control = {}
    for b in layers["bids"].get("items", []):
        cno = b.get("controlNo")
        if cno:
            bids_by_control[cno] = b
        if not is_valid_http_url(b.get("officialUrl")):
            errors.append(f"bids/{cno}: invalid or missing officialUrl {b.get('officialUrl')!r}")
        _check_sources_urls(b.get("sources"), f"bids/{cno}", errors)
    for idx, ex in enumerate(layers["bids"].get("exceptions", [])):
        if isinstance(ex, dict) and ex.get("sourceUrl") and not is_valid_http_url(ex.get("sourceUrl")):
            errors.append(f"bids.exceptions[{idx}]: invalid sourceUrl {ex.get('sourceUrl')!r}")

    council_by_id = {it["id"]: it for it in items}

    # Proposals URL + evidenceRefs referential integrity + date skew warning
    proposals_updated_raw = layers["proposals"].get("updatedAt")
    bids_updated_raw = layers["bids"].get("updatedAt")
    proposals_updated = parse_iso_date(proposals_updated_raw)
    bids_updated = parse_iso_date(bids_updated_raw)

    if proposals_updated and bids_updated and proposals_updated < bids_updated:
        warnings.append(
            f"proposals.updatedAt ({proposals_updated_raw}) < bids.updatedAt ({bids_updated_raw}): "
            "仮説データが最新入札より古い可能性があります"
        )

    for prop in layers["proposals"].get("items", []):
        pid = prop.get("id", "?")
        pcity = prop.get("cityId")
        if not is_valid_http_url(prop.get("officialUrl")):
            errors.append(f"proposals/{pid}: invalid or missing officialUrl {prop.get('officialUrl')!r}")
        _check_sources_urls(prop.get("sources"), f"proposals/{pid}", errors)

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

        for bref in refs.get("budgets", []):
            if not isinstance(bref, str):
                continue
            if bref != pcity:
                errors.append(f"proposals/{pid}: evidenceRefs.budgets {bref!r} cityId != {pcity!r}")
            if bref not in budgets_by_city:
                errors.append(f"proposals/{pid}: evidenceRefs.budgets missing city {bref!r}")

    summary = {
        "council_total": len(items),
        "by_status": index["counts"]["byStatus"],
        "by_session": index["counts"]["bySessionKey"],
        "proposals_total": len(layers["proposals"].get("items", [])),
        "warnings": len(warnings),
    }
    return errors, warnings, summary


def main():
    errors, warnings, summary = validate(ROOT)
    for warn in warnings:
        print("WARN:", warn)
    if errors:
        print("FAIL")
        for error in errors:
            print("-", error)
        return 1
    print(f"OK council={summary['council_total']} "
          f"proposals={summary['proposals_total']} "
          f"warnings={summary['warnings']} "
          f"status={summary['by_status']} "
          f"sessions={summary['by_session']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
