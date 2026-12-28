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
