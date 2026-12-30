#!/usr/bin/env python3
"""Verify pinned pdfPage references and quotes in plan (and optional budget) PDFs.

Detects silent PDF page shifts when municipalities replace published PDF files.
Uses ``pdftotext`` and ``pdfinfo`` when available (with optional ``pypdf`` fallback).

Usage:
    python3 scripts/verify_plan_pages.py [--root <repo>] [--pdf-dir <dir>]
        [--pdf-map <json>] [--fetch] [--cache-dir <dir>] [--search-window 3]
        [--search-all] [--include-budgets] [--format text|json] [--strict]
"""
import argparse
import collections
import hashlib
import json
import pathlib
import re
import shutil
import subprocess
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent

FAIL_STATUSES = {
    "page_shifted",
    "quote_not_found",
    "page_out_of_range",
    "missing_pdf_url",
    "fetch_failed",
}
DEFAULT_USER_AGENT = "PublicEye-VerifyPlanPages/1.0 (+public-info-verification)"


def normalize_pdf_text(text):
    """Normalize PDF-extracted text and quotes for robust matching."""
    norm = unicodedata.normalize("NFKC", str(text or "")).lower()
    # Remove ASCII/Unicode whitespace and common line-break hyphens/soft hyphens
    norm = norm.replace("\u00ad", "")
    norm = re.sub(r"[\s\u3000\u200b\ufeff]+", "", norm)
    return norm


_BUDGET_NAME_SPLIT_RE = re.compile(r"[\s\u3000（）()「」『』【】\[\]/／・、。，．:：;；]+")
_BUDGET_AMOUNT_RE = re.compile(r"\d{1,3}(?:,\d{3})+|\d{4,}")
_BUDGET_GENERIC_TOKENS = {"事業", "工事", "委託", "委託料", "業務", "整備", "当初", "補正", "一般会計", "特別会計"}


def _extract_budget_fallback_tokens(name, amount):
    """Extract normalized keywords and numeric amount tokens for budget PDF fallback matching."""
    name_tokens = []
    seen_name = set()
    for part in _BUDGET_NAME_SPLIT_RE.split(unicodedata.normalize("NFKC", str(name or ""))):
        tok = part.strip()
        if not tok:
            continue
        cleaned = re.sub(r"(業務委託料|委託料|整備工事|整備事業|管理事業|推進事業|事業|工事)$", "", tok)
        candidates = [cleaned, tok] if (cleaned and cleaned != tok) else [tok]
        for cand in candidates:
            nc = normalize_pdf_text(cand)
            if len(nc) >= 3 and nc not in _BUDGET_GENERIC_TOKENS and nc not in seen_name:
                seen_name.add(nc)
                name_tokens.append(nc)

    amount_tokens = []
    seen_amt = set()
    amt_norm = unicodedata.normalize("NFKC", str(amount or ""))
    # Skip parent-total notes like "内訳額は…未記載" when extracting specific amount
    for m in _BUDGET_AMOUNT_RE.findall(amt_norm):
        digits = m.replace(",", "")
        if len(digits) >= 3 and digits not in seen_amt:
            seen_amt.add(digits)
            amount_tokens.append(digits)
    return name_tokens, amount_tokens


def _match_budget_fallback(norm_page, name_tokens, amount_tokens):
    """Return list of matched tokens if a budget PDF page matches fallback keywords/amounts."""
    if not norm_page:
        return []
    page_digits = re.sub(r",", "", norm_page)
    matched_names = [t for t in name_tokens if t in norm_page]
    matched_amts = [a for a in amount_tokens if a in page_digits]
    if matched_names and (not amount_tokens or matched_amts):
        return matched_names + matched_amts
    if len(matched_names) >= 2:
        return matched_names
    if not name_tokens and matched_amts:
        return matched_amts
    return []


def _is_valid_http_url(url):
    if not isinstance(url, str) or not url.strip() or url != url.strip():
        return False
    parsed = urllib.parse.urlparse(url)
    return parsed.scheme in ("http", "https") and bool(parsed.netloc) and "." in parsed.netloc


def _url_cache_filename(url):
    parsed = urllib.parse.urlparse(url)
    base = pathlib.Path(parsed.path).name or "document.pdf"
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", base)
    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()[:10]
    return f"{digest}_{base}"


def _resolve_local_pdf(url, pdf_dir=None, pdf_map=None, cache_dir=None):
    if pdf_map and url in pdf_map:
        candidate = pathlib.Path(pdf_map[url])
        if candidate.exists():
            return candidate
    if pdf_dir:
        d = pathlib.Path(pdf_dir)
        parsed = urllib.parse.urlparse(url)
        basename = pathlib.Path(parsed.path).name
        candidates = []
        if basename:
            candidates.append(d / basename)
        digest8 = hashlib.sha256(url.encode("utf-8")).hexdigest()[:8]
        digest10 = hashlib.sha256(url.encode("utf-8")).hexdigest()[:10]
        if basename:
            candidates.append(d / f"{digest8}_{basename}")
            candidates.append(d / f"{digest10}_{basename}")
        candidates.append(d / f"{digest8}.pdf")
        candidates.append(d / f"{digest10}.pdf")
        for c in candidates:
            if c.exists():
                return c
    if cache_dir:
        c = pathlib.Path(cache_dir) / _url_cache_filename(url)
        if c.exists():
            return c
    return None


def _fetch_pdf(url, cache_dir, timeout=30):
    target_dir = pathlib.Path(cache_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / _url_cache_filename(url)
    req = urllib.request.Request(url, headers={"User-Agent": DEFAULT_USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        content = resp.read()
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_bytes(content)
    tmp.replace(target)
    return target


def _has_poppler():
    return bool(shutil.which("pdftotext") and shutil.which("pdfinfo"))


def _get_pdf_page_count(pdf_path):
    if shutil.which("pdfinfo"):
        res = subprocess.run(
            ["pdfinfo", str(pdf_path)],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode == 0:
            m = re.search(r"^Pages:\s+(\d+)", res.stdout, flags=re.M)
            if m:
                return int(m.group(1))
    try:
        import pypdf  # type: ignore

        reader = pypdf.PdfReader(str(pdf_path))
        return len(reader.pages)
    except Exception:
        return None


def _extract_pdf_page_text(pdf_path, page_num):
    if shutil.which("pdftotext"):
        res = subprocess.run(
            ["pdftotext", "-f", str(page_num), "-l", str(page_num), str(pdf_path), "-"],
            capture_output=True,
            text=True,
            errors="replace",
            timeout=30,
        )
        if res.returncode == 0:
            return res.stdout
    try:
        import pypdf  # type: ignore

        reader = pypdf.PdfReader(str(pdf_path))
        if 1 <= page_num <= len(reader.pages):
            return reader.pages[page_num - 1].extract_text() or ""
    except Exception:
        pass
    raise RuntimeError(f"failed to extract page {page_num} from {pdf_path}")


def collect_pdf_targets(root=ROOT, include_budgets=False):
    root = pathlib.Path(root)
    plans_data = json.loads((root / "data" / "plans.json").read_text(encoding="utf-8"))
    proposals_data = json.loads((root / "data" / "proposals.json").read_text(encoding="utf-8"))
    plans_by_city = {
        p["cityId"]: p
        for p in (plans_data.get("items") or [])
        if isinstance(p, dict) and p.get("cityId")
    }

    targets = []
    for prop in proposals_data.get("items") or []:
        if not isinstance(prop, dict):
            continue
        pid = prop.get("id")
        for idx, ps in enumerate(prop.get("planSources") or []):
            if not isinstance(ps, dict):
                continue
            pdf_page = ps.get("pdfPage")
            if not (isinstance(pdf_page, int) and not isinstance(pdf_page, bool) and pdf_page >= 1):
                continue
            ref = ps.get("ref") or ""
            effective_url = ps.get("pdfUrl")
            if not effective_url and ":" in ref:
                rcity, rkey = ref.split(":", 1)
                sec = (plans_by_city.get(rcity) or {}).get(rkey)
                if isinstance(sec, dict):
                    effective_url = sec.get("pdfUrl")
            targets.append({
                "layer": "proposals",
                "ownerId": pid,
                "ref": ref,
                "index": idx,
                "pdfUrl": effective_url,
                "pdfPage": pdf_page,
                "printedPage": ps.get("printedPage"),
                "quote": ps.get("quote"),
            })

    if include_budgets and (root / "data" / "budgets.json").exists():
        budgets_data = json.loads((root / "data" / "budgets.json").read_text(encoding="utf-8"))
        for city in budgets_data.get("items") or []:
            if not isinstance(city, dict):
                continue
            cid = city.get("cityId")
            item_groups = [(city.get("items") or [], city.get("sources") or [])]
            for arch in city.get("archives") or []:
                if isinstance(arch, dict):
                    item_groups.append((arch.get("items") or [], arch.get("sources") or []))
            for grp, src_list in item_groups:
                src_status_by_url = {
                    s.get("url"): s.get("pdfTextStatus")
                    for s in src_list
                    if isinstance(s, dict) and s.get("url") and s.get("pdfTextStatus")
                }
                for idx, bit in enumerate(grp):
                    if not isinstance(bit, dict):
                        continue
                    pdf_page = bit.get("pdfPage")
                    if not (isinstance(pdf_page, int) and not isinstance(pdf_page, bool) and pdf_page >= 1):
                        continue
                    s_url = bit.get("sourceUrl")
                    targets.append({
                        "layer": "budgets",
                        "ownerId": bit.get("id") or f"{cid}:{bit.get('name') or idx}",
                        "ref": f"{cid}:{bit.get('name') or ''}",
                        "index": idx,
                        "pdfUrl": s_url,
                        "pdfPage": pdf_page,
                        "printedPage": bit.get("printedPage"),
                        "quote": bit.get("quote"),
                        "itemName": bit.get("name"),
                        "itemAmount": bit.get("amount"),
                        "pdfTextStatus": bit.get("pdfTextStatus") or src_status_by_url.get(s_url),
                    })
    return targets


def verify_single_target(target, pdf_path, search_window=3, search_all=False, page_cache=None):
    url = target.get("pdfUrl")
    page_num = target["pdfPage"]
    quote = target.get("quote")
    norm_quote = normalize_pdf_text(quote) if quote else ""

    if page_cache is None:
        page_cache = {}
    key_prefix = str(pdf_path)

    def get_page(pn):
        ck = (key_prefix, pn)
        if ck not in page_cache:
            page_cache[ck] = _extract_pdf_page_text(pdf_path, pn)
        return page_cache[ck]

    total_pages = _get_pdf_page_count(pdf_path)
    if total_pages is not None and page_num > total_pages:
        return {
            **target,
            "localPdf": str(pdf_path),
            "totalPages": total_pages,
            "status": "page_out_of_range",
            "foundOnPages": [],
            "detail": f"pdfPage {page_num} exceeds totalPages {total_pages}",
        }

    page_text = get_page(page_num)
    norm_page = normalize_pdf_text(page_text)

    if not norm_quote:
        if not norm_page:
            pts_note = f" (pdfTextStatus={target.get('pdfTextStatus')})" if target.get("pdfTextStatus") else ""
            return {
                **target,
                "localPdf": str(pdf_path),
                "totalPages": total_pages,
                "status": "unverifiable_image_pdf",
                "foundOnPages": [],
                "detail": f"page text empty (likely scanned image PDF){pts_note}",
            }
        # A-10: fallback keyword + amount matching for budgets when quote is omitted
        if target.get("layer") == "budgets" and (target.get("itemName") or target.get("itemAmount")):
            name_tokens, amount_tokens = _extract_budget_fallback_tokens(
                target.get("itemName"), target.get("itemAmount")
            )
            if name_tokens or amount_tokens:
                hits = _match_budget_fallback(norm_page, name_tokens, amount_tokens)
                if hits:
                    return {
                        **target,
                        "localPdf": str(pdf_path),
                        "totalPages": total_pages,
                        "status": "ok_fallback_matched",
                        "foundOnPages": [page_num],
                        "detail": f"fallback matched on pdfPage {page_num}: {hits[:4]}",
                    }
                # Search adjacent/all pages for shift detection
                if total_pages is not None:
                    if search_all:
                        fb_candidates = [p for p in range(1, total_pages + 1) if p != page_num]
                    else:
                        lo = max(1, page_num - max(0, search_window))
                        hi = min(total_pages, page_num + max(0, search_window))
                        fb_candidates = [p for p in range(lo, hi + 1) if p != page_num]
                else:
                    lo = max(1, page_num - max(0, search_window))
                    hi = page_num + max(0, search_window)
                    fb_candidates = [p for p in range(lo, hi + 1) if p != page_num]
                fb_found = []
                for cand in fb_candidates:
                    try:
                        cnorm = normalize_pdf_text(get_page(cand))
                    except RuntimeError:
                        continue
                    if _match_budget_fallback(cnorm, name_tokens, amount_tokens):
                        fb_found.append(cand)
                if fb_found:
                    return {
                        **target,
                        "localPdf": str(pdf_path),
                        "totalPages": total_pages,
                        "status": "page_shifted",
                        "foundOnPages": fb_found,
                        "detail": (
                            f"fallback tokens missing on pdfPage {page_num}, "
                            f"found on page(s) {fb_found}"
                        ),
                    }
                return {
                    **target,
                    "localPdf": str(pdf_path),
                    "totalPages": total_pages,
                    "status": "quote_not_found",
                    "foundOnPages": [],
                    "detail": (
                        f"fallback budget keywords/amount not found on pdfPage {page_num} "
                        f"or searched pages ({url})"
                    ),
                }
        return {
            **target,
            "localPdf": str(pdf_path),
            "totalPages": total_pages,
            "status": "ok_page_in_range_no_quote",
            "foundOnPages": [page_num],
            "detail": f"page {page_num}/{total_pages or '?'} readable (no quote specified)",
        }

    if norm_quote in norm_page:
        return {
            **target,
            "localPdf": str(pdf_path),
            "totalPages": total_pages,
            "status": "ok",
            "foundOnPages": [page_num],
            "detail": f"quote matched on pdfPage {page_num}",
        }

    # Determine candidate pages to inspect for page shift
    if total_pages is not None:
        if search_all:
            candidates = [p for p in range(1, total_pages + 1) if p != page_num]
        else:
            lo = max(1, page_num - max(0, search_window))
            hi = min(total_pages, page_num + max(0, search_window))
            candidates = [p for p in range(lo, hi + 1) if p != page_num]
    else:
        lo = max(1, page_num - max(0, search_window))
        hi = page_num + max(0, search_window)
        candidates = [p for p in range(lo, hi + 1) if p != page_num]

    found_pages = []
    any_text = bool(norm_page)
    for cand in candidates:
        try:
            ctxt = get_page(cand)
        except RuntimeError:
            continue
        cnorm = normalize_pdf_text(ctxt)
        if cnorm:
            any_text = True
        if norm_quote in cnorm:
            found_pages.append(cand)

    if found_pages:
        return {
            **target,
            "localPdf": str(pdf_path),
            "totalPages": total_pages,
            "status": "page_shifted",
            "foundOnPages": found_pages,
            "detail": f"quote missing on pdfPage {page_num}, found on page(s) {found_pages}",
        }

    if not any_text or not norm_page:
        return {
            **target,
            "localPdf": str(pdf_path),
            "totalPages": total_pages,
            "status": "unverifiable_image_pdf",
            "foundOnPages": [],
            "detail": f"no extractable text on pdfPage {page_num} (likely image PDF)",
        }

    return {
        **target,
        "localPdf": str(pdf_path),
        "totalPages": total_pages,
        "status": "quote_not_found",
        "foundOnPages": [],
        "detail": f"quote not found on pdfPage {page_num} or searched pages ({url})",
    }


def verify_plan_pages(
    root=ROOT,
    pdf_dir=None,
    pdf_map=None,
    fetch=False,
    cache_dir=None,
    search_window=3,
    search_all=False,
    include_budgets=False,
):
    targets = collect_pdf_targets(root=root, include_budgets=include_budgets)
    results = []
    page_cache = {}
    fetched_errors = {}

    for target in targets:
        url = target.get("pdfUrl")
        if not _is_valid_http_url(url):
            results.append({
                **target,
                "localPdf": None,
                "totalPages": None,
                "status": "missing_pdf_url",
                "foundOnPages": [],
                "detail": f"missing or invalid pdfUrl: {url!r}",
            })
            continue

        local_pdf = _resolve_local_pdf(url, pdf_dir=pdf_dir, pdf_map=pdf_map, cache_dir=cache_dir)
        if local_pdf is None and fetch:
            if url in fetched_errors:
                results.append({
                    **target,
                    "localPdf": None,
                    "totalPages": None,
                    "status": "fetch_failed",
                    "foundOnPages": [],
                    "detail": fetched_errors[url],
                })
                continue
            target_cache_dir = cache_dir or (pathlib.Path(root) / ".cache" / "plan-pdfs")
            try:
                local_pdf = _fetch_pdf(url, target_cache_dir)
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                msg = f"failed to fetch {url}: {exc}"
                fetched_errors[url] = msg
                results.append({
                    **target,
                    "localPdf": None,
                    "totalPages": None,
                    "status": "fetch_failed",
                    "foundOnPages": [],
                    "detail": msg,
                })
                continue

        if local_pdf is None:
            results.append({
                **target,
                "localPdf": None,
                "totalPages": None,
                "status": "skipped_no_local_pdf",
                "foundOnPages": [],
                "detail": "no local PDF available (provide --pdf-dir, --pdf-map, or --fetch)",
            })
            continue

        results.append(
            verify_single_target(
                target,
                local_pdf,
                search_window=search_window,
                search_all=search_all,
                page_cache=page_cache,
            )
        )

    counts = dict(sorted(collections.Counter(r["status"] for r in results).items()))
    fail_count = sum(1 for r in results if r["status"] in FAIL_STATUSES)
    return {
        "totalTargets": len(results),
        "extractor": "poppler" if _has_poppler() else "pypdf_fallback",
        "counts": counts,
        "failCount": fail_count,
        "results": results,
    }


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Verify pinned pdfPage numbers and quotes against PDFs.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--pdf-dir", help="Directory containing local PDF files")
    parser.add_argument("--pdf-map", help="JSON file mapping pdfUrl -> local PDF path")
    parser.add_argument("--fetch", action="store_true", help="Download missing PDFs into cache dir")
    parser.add_argument("--cache-dir", help="Cache directory for downloaded PDFs")
    parser.add_argument("--search-window", type=int, default=3, help="Adjacent pages to search for shifts")
    parser.add_argument("--search-all", action="store_true", help="Search all pages when quote misses target page")
    parser.add_argument("--include-budgets", action="store_true", help="Also verify budgets.json pdfPage entries")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    parser.add_argument("--strict", action="store_true", help="Exit 1 on page shifts/missing quotes/errors")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    pdf_map = None
    if args.pdf_map:
        pdf_map = json.loads(pathlib.Path(args.pdf_map).read_text(encoding="utf-8"))
        if not isinstance(pdf_map, dict):
            print("ERROR: --pdf-map must contain a JSON object {url: path}", file=sys.stderr)
            return 2

    report = verify_plan_pages(
        root=pathlib.Path(args.root),
        pdf_dir=args.pdf_dir,
        pdf_map=pdf_map,
        fetch=args.fetch,
        cache_dir=args.cache_dir,
        search_window=args.search_window,
        search_all=args.search_all,
        include_budgets=args.include_budgets,
    )

    if args.format == "json":
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(
            f"verify_plan_pages total={report['totalTargets']} "
            f"fails={report['failCount']} counts={report['counts']}"
        )
        for r in report["results"]:
            if r["status"] not in ("ok", "ok_fallback_matched", "ok_page_in_range_no_quote", "skipped_no_local_pdf"):
                print(
                    f"- [{r['status']}] {r['ownerId']} {r['ref']} p.{r['pdfPage']}: {r['detail']}"
                )

    if args.strict and report["failCount"] > 0:
        return 1
    # Always fail when a pinned pdfPage has an unresolvable pdfUrl.
    if report["counts"].get("missing_pdf_url", 0) > 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
