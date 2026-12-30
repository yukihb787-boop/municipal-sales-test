#!/usr/bin/env python3
"""Export public municipal brief data as Markdown for internal Copilot matching.

Reads only public repository data under `data/` (manifest, plans, budgets,
bids, proposals, council index and per-city council details). Never reads
or outputs `internalNote`, browser localStorage visit notes, or internal
edit history tokens.

Usage:
    python3 scripts/export_brief_md.py --check
    python3 scripts/export_brief_md.py --city ageo -o out/ageo_brief.md
"""
import argparse
import datetime
import json
import pathlib
import re
import sys
from urllib.parse import urlparse

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from app_meta import (  # noqa: E402
    AMOUNT_BASIS_FALLBACK,
    AMOUNT_BASIS_LABELS,
    BID_CHANNEL_LABELS,
    BLOCKED_BID_VERIFICATION_STATUSES as BLOCKED_BID_STATUSES,
    BUDGET_STATUS_LABELS,
    CITIES as CITY_ORDER,
    CITY_IDS,
    CITY_NAMES as CITY_NAME_MAP,
    CITY_REGIONS,
    CONTRACT_STATUS_LABELS,
    COUNCIL_STATUS_LABELS,
    EXCEPTION_STATUS_LABELS,
    FORBIDDEN_VISIBLE_TOKENS,
    PLAN_KEY_LABELS,
    POLICY_STATUS_LABELS,
    SPECIFICITY_LABELS,
    classify_url_specificity as _meta_classify_url_specificity,
)
from atomic_io import atomic_write_text  # noqa: E402
from bids_loader import build_bid_lookup, load_bids_merged, resolve_bid_ref  # noqa: E402
from council_loader import merge_council_maps  # noqa: E402

MD_LINK_RE = re.compile(r"\[([^\]]*)\]\(([^)]+)\)")
ISO_DATE_PREFIX_RE = re.compile(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$")


def _load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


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


def _encode_md_url(url):
    safe = _safe_http_url(url)
    if not safe:
        return ""
    return (
        safe.replace(" ", "%20")
        .replace("\t", "%09")
        .replace("\n", "")
        .replace("\r", "")
        .replace("(", "%28")
        .replace(")", "%29")
    )


def _clean_md_label(label):
    text = str(label or "").replace("\r", " ").replace("\n", " ").strip()
    text = re.sub(r"\s+", " ", text)
    return text.replace("[", "［").replace("]", "］")


def _md_link(url, label=None):
    encoded = _encode_md_url(url)
    if not encoded:
        return "出典URL未確認"
    text = _clean_md_label(label or url)
    return f"[{text}]({encoded})"


def _classify_url_specificity(url, layer, item=None, budget_items=None, bid_items=None, council_items=None):
    return _meta_classify_url_specificity(
        url,
        layer,
        item=item,
        budget_items=budget_items,
        bid_items=bid_items,
        council_items=council_items,
    )


def _spec_label(url, layer, item=None, budget_items=None):
    code = _classify_url_specificity(url, layer, item=item, budget_items=budget_items)
    return SPECIFICITY_LABELS.get(code, "URLなし")


def _extra_bid_sources_line(bid, indent):
    main_url = _safe_http_url((bid or {}).get("officialUrl"))
    srcs = (bid or {}).get("sources") or []
    seen = {main_url} if main_url else set()
    parts = []
    for s in srcs:
        if not isinstance(s, dict):
            continue
        u = _safe_http_url(s.get("url"))
        if not u or u in seen:
            continue
        seen.add(u)
        s_spec_code = s.get("specificity")
        if s_spec_code in ("direct", "list", "portal"):
            s_spec = SPECIFICITY_LABELS.get(s_spec_code, "URLなし")
        else:
            s_spec = _spec_label(u, "bids", item={"sources": [s]})
        label = s.get("label") or s.get("title") or u
        parts.append(f"{_md_link(u, label)}（{s_spec}）")
    if not parts:
        return ""
    return f"{indent}- 関連出典: " + " / ".join(parts)


def _build_pdf_page_url(pdf_url, pdf_page):
    safe = _safe_http_url(pdf_url)
    if not safe:
        return ""
    if isinstance(pdf_page, int) and not isinstance(pdf_page, bool) and pdf_page >= 1:
        base = re.sub(r"#.*$", "", safe)
        return f"{base}#page={pdf_page}"
    return safe


def _format_pdf_page_text(pdf_page, printed_page=None):
    if not isinstance(pdf_page, int) or isinstance(pdf_page, bool) or pdf_page < 1:
        return ""
    text = f"公式PDF p.{pdf_page}"
    if printed_page is not None and str(printed_page).strip() != "":
        pr = str(printed_page).strip()
        if pr != str(pdf_page):
            text += f"（印字p.{pr}）"
    return text


def _is_ordered_proposal(prop):
    return bool(prop and (prop.get("isAlreadyOrdered") is True or prop.get("aiState") == "ordered_follow"))


def _is_withdrawn_council(item):
    return bool(item and item.get("closed") == "withdrawn")


def _effective_council_status(item):
    if _is_withdrawn_council(item):
        return "withdrawn"
    return (item or {}).get("status") or "unknown"


def _format_session_key(session_key):
    if not session_key:
        return "会期未確認"
    m = re.match(r"^(\d{4})-(\d{2})$", str(session_key))
    if m:
        return f"{m.group(1)}年{int(m.group(2))}月定例会"
    return str(session_key)


def _format_progress(progress_bucket, progress):
    bucket = progress_bucket or ""
    detail = progress or ""
    if bucket == "検討":
        if detail and detail != bucket:
            return f"{detail}（検討：実施決定ではない）"
        return "検討（実施決定ではない）"
    if detail and bucket and detail != bucket and bucket not in detail:
        return f"{bucket} / {detail}"
    return detail or bucket or "未確認"


def _format_bid_amount(amount):
    if amount is None or amount == "":
        return "金額未確認"
    if isinstance(amount, str):
        return amount
    if isinstance(amount, (int, float)) and not isinstance(amount, bool):
        if amount == 0:
            return "金額未確認（データ値: 0）"
        if isinstance(amount, int) or float(amount).is_integer():
            return f"{int(amount):,}"
        return f"{amount:,}"
    return str(amount)


def _format_amount_basis(basis):
    return AMOUNT_BASIS_LABELS.get(basis or "", AMOUNT_BASIS_FALLBACK)


def _format_contract_status(status):
    key = status or "UNKNOWN"
    return CONTRACT_STATUS_LABELS.get(key, str(status))


def _format_exception_status(status):
    key = status or "UNKNOWN"
    return EXCEPTION_STATUS_LABELS.get(key, str(status))


def _is_bid_flagged(bid):
    if not isinstance(bid, dict):
        return True
    if bid.get("deletionRecommended") is True:
        return True
    if bid.get("verificationStatus") in BLOCKED_BID_STATUSES:
        return True
    if bid.get("dataQualityFlag"):
        return True
    return False


def _parse_open_date_key(val):
    if not isinstance(val, str):
        return ""
    m = ISO_DATE_PREFIX_RE.match(val.strip())
    if not m:
        return ""
    return f"{m.group(1)}-{m.group(2).zfill(2)}-{m.group(3).zfill(2)}"


def _sort_bids_desc(items):
    def key(b):
        dk = _parse_open_date_key((b or {}).get("openDate"))
        has_date = 0 if dk else 1
        inv_date = "".join(chr(ord("9") - ord(c)) if c.isdigit() else c for c in dk) if dk else ""
        rec = str((b or {}).get("recordKey") or (b or {}).get("controlNo") or (b or {}).get("title") or "")
        return (has_date, inv_date, rec)

    return sorted(items, key=key)


def _sort_council_newest(items):
    def key(it):
        sk = str((it or {}).get("sessionKey") or "")
        md = str((it or {}).get("meetingDate") or "")
        cid = str((it or {}).get("id") or "")
        inv_sk = "".join(chr(ord("9") - ord(c)) if c.isdigit() else c for c in sk) if sk else ""
        inv_md = "".join(chr(ord("9") - ord(c)) if c.isdigit() else c for c in md) if md else ""
        return (0 if sk else 1, inv_sk, 0 if md else 1, inv_md, cid)

    return sorted(items, key=key)


def _council_status_counts(items):
    out = {"total": len(items), "confirmed": 0, "provisional": 0, "unknown": 0, "withdrawn": 0}
    for it in items:
        eff = _effective_council_status(it)
        if eff in out:
            out[eff] += 1
        else:
            out["unknown"] += 1
    return out


def _single_line(val, fallback="未記載"):
    if val is None:
        return fallback
    text = re.sub(r"\s+", " ", str(val).replace("\r", " ").replace("\n", " ")).strip()
    return text if text else fallback


def _current_jst_timestamp():
    jst = datetime.timezone(datetime.timedelta(hours=9))
    return datetime.datetime.now(jst).strftime("%Y-%m-%d %H:%M:%S +09:00")


def load_repo_data(root=ROOT, city_id=None):
    """Load public data layers from repository root."""
    root = pathlib.Path(root)
    if city_id in ("", "all", None):
        selected_city = None
    elif city_id in CITY_NAME_MAP:
        selected_city = city_id
    else:
        raise ValueError(f"Unknown cityId: {city_id!r}. Valid values: {', '.join(CITY_IDS)} or 'all'")

    target_cities = [selected_city] if selected_city else list(CITY_IDS)
    council_details = {}
    for cid in target_cities:
        detail_path = root / "data" / "council" / f"{cid}.json"
        if detail_path.exists():
            council_details[cid] = _load_json(detail_path)

    return {
        "manifest": _load_json(root / "data" / "manifest.json"),
        "plans": _load_json(root / "data" / "plans.json"),
        "budgets": _load_json(root / "data" / "budgets.json"),
        "bids": load_bids_merged(root),
        "proposals": _load_json(root / "data" / "proposals.json"),
        "councilIndex": _load_json(root / "data" / "council" / "index.json"),
        "councilDetails": council_details,
    }


def _render_plan_budget_block(city_id, city_name, plan_obj, budget_obj, budget_items_all):
    lines = ["### 自治体基礎情報・計画・予算【事実】", ""]
    if plan_obj:
        top_url = plan_obj.get("officialUrl")
        if _safe_http_url(top_url):
            lines.append(f"- 自治体公式: {_md_link(top_url, city_name + '公式サイト')}")
        cp = plan_obj.get("comprehensivePlan")
        if isinstance(cp, dict):
            parts = [f"総合計画: {_single_line(cp.get('title'))}"]
            links = []
            if _safe_http_url(cp.get("url")):
                links.append(f"{_md_link(cp['url'], '公式ページ')}（{_spec_label(cp['url'], 'plans')}）")
            if _safe_http_url(cp.get("pdfUrl")) and cp.get("pdfUrl") != cp.get("url"):
                links.append(f"{_md_link(cp['pdfUrl'], '公式PDF')}（{_spec_label(cp['pdfUrl'], 'plans')}）")
            if links:
                parts.append(" / ".join(links))
            lines.append("- " + " — ".join(parts))
        dx = plan_obj.get("dxPlan")
        if isinstance(dx, dict):
            parts = [f"DX推進計画: {_single_line(dx.get('title'))}"]
            links = []
            if _safe_http_url(dx.get("url")):
                links.append(f"{_md_link(dx['url'], '公式ページ')}（{_spec_label(dx['url'], 'plans')}）")
            if _safe_http_url(dx.get("pdfUrl")) and dx.get("pdfUrl") != dx.get("url"):
                links.append(f"{_md_link(dx['pdfUrl'], '公式PDF')}（{_spec_label(dx['pdfUrl'], 'plans')}）")
            if links:
                parts.append(" / ".join(links))
            lines.append("- " + " — ".join(parts))
        mp_periods = plan_obj.get("masterPlanPeriods")
        if isinstance(mp_periods, dict):
            parts = [
                f"都市計画マスタープラン期間: 目標年次 {_single_line(mp_periods.get('targetYear'), '未確認')} / "
                f"改定作業 {_single_line(mp_periods.get('revisionWorkPeriod'), '未確認')}"
            ]
            links = []
            if _safe_http_url(mp_periods.get("url")):
                links.append(_md_link(mp_periods["url"], "公式ページ"))
            if _safe_http_url(mp_periods.get("pdfUrl")) and mp_periods.get("pdfUrl") != mp_periods.get("url"):
                links.append(_md_link(mp_periods["pdfUrl"], "公式PDF"))
            if links:
                parts.append(" / ".join(links))
            lines.append("- " + " — ".join(parts))
        mp = plan_obj.get("mayorPolicy")
        if isinstance(mp, dict):
            st_label = POLICY_STATUS_LABELS.get(mp.get("status"), f"施政方針: {mp.get('status') or '未確認'}")
            mayor = _single_line(mp.get("mayorName"), "未記載")
            title = _single_line(mp.get("officialTitle"), "施政方針")
            pub = _single_line(mp.get("publishedDate"), "公表日未確認")
            links = []
            if _safe_http_url(mp.get("url")):
                links.append(f"{_md_link(mp['url'], '公式ページ（リンクのみ）')}（{_spec_label(mp['url'], 'plans')}）")
            if _safe_http_url(mp.get("pdfUrl")) and mp.get("pdfUrl") != mp.get("url"):
                links.append(f"{_md_link(mp['pdfUrl'], '公式PDF（リンクのみ）')}（{_spec_label(mp['pdfUrl'], 'plans')}）")
            line = f"- {st_label}（{mayor} / {title} / {pub}）"
            if links:
                line += " — " + " / ".join(links)
            lines.append(line)
    else:
        lines.append("- 計画情報: 未収録")

    if budget_obj:
        bst = BUDGET_STATUS_LABELS.get(budget_obj.get("status"), f"予算: {budget_obj.get('status') or '未確認'}")
        b_type = _single_line(budget_obj.get("budgetType"), "区分未確認")
        b_title = _single_line(budget_obj.get("title"), "予算概要未記載")
        b_amt = _single_line(budget_obj.get("amount"), "未確認")
        b_link = ""
        if _safe_http_url(budget_obj.get("officialUrl")):
            b_link = (
                f" — {_md_link(budget_obj['officialUrl'], '公式予算ページ')}"
                f"（{_spec_label(budget_obj['officialUrl'], 'budgets', item=budget_obj, budget_items=budget_items_all)}）"
            )
        lines.append(f"- {bst}（{b_type}）: {b_title} / 金額記載: {b_amt}{b_link}")
        direct_pdfs = [
            s
            for s in (budget_obj.get("sources") or [])
            if isinstance(s, dict)
            and _safe_http_url(s.get("url"))
            and s.get("url") != budget_obj.get("officialUrl")
            and s.get("specificity") == "direct"
        ]
        if direct_pdfs:
            pdf_links = [
                _md_link(s["url"], s.get("title") or s.get("label") or s["url"])
                for s in direct_pdfs
            ]
            lines.append(f"  - 関連公式PDF（直リンク）: " + " / ".join(pdf_links))
        archives = [a for a in (budget_obj.get("archives") or []) if isinstance(a, dict)]
        for arch in archives:
            a_fy = _single_line(arch.get("fiscalYear"), "過年度")
            a_st = BUDGET_STATUS_LABELS.get(arch.get("status"), f"予算: {arch.get('status') or '未確認'}")
            a_title = _single_line(arch.get("title"), "予算概要未記載")
            a_amt = _single_line(arch.get("amount"), "未確認")
            a_link = ""
            if _safe_http_url(arch.get("officialUrl")):
                a_link = (
                    f" — {_md_link(arch['officialUrl'], f'FY{a_fy}公式予算ページ')}"
                    f"（{_spec_label(arch['officialUrl'], 'budgets', item=arch, budget_items=budget_items_all)}）"
                )
            lines.append(f"  - 過年度予算アーカイブ（FY{a_fy}・{a_st}）: {a_title} / 金額記載: {a_amt}{a_link}")
    else:
        lines.append("- 予算情報: 未収録")

    lines.append("")
    return lines


def _extract_question_text(q):
    if isinstance(q, dict):
        text = q.get("text")
        return text if isinstance(text, str) and text.strip() else ""
    if isinstance(q, str) and q.strip():
        return q
    return ""


def _render_proposal_block(
    prop,
    plan_obj,
    budget_obj,
    budget_items_all,
    bids_by_rkey,
    bids_by_cno_list,
    council_idx_by_id,
    council_detail_by_id,
):
    ordered = _is_ordered_proposal(prop)
    if ordered:
        state_badge = "既発注・フォロー（新規提案候補から除外）"
    elif prop.get("aiState") == "urgent":
        state_badge = "急ぎ"
    elif prop.get("aiState") == "nurture":
        state_badge = "仕込み"
    else:
        state_badge = str(prop.get("aiState") or "区分未確認")

    pid = prop.get("id", "")
    title = _single_line(prop.get("title"), "無題")
    lines = [
        f"##### [{state_badge}] {title} (`{pid}`)",
        "",
    ]
    if ordered:
        lines.append(
            "- **区分**: **既発注・フォロー（新規提案候補から除外 / isAlreadyOrdered: true）**"
        )
    else:
        lines.append(f"- **区分**: 新規提案候補（{state_badge} / isAlreadyOrdered: false）")
    lines.append(f"- **最終確認日**: {_single_line(prop.get('lastVerifiedAt'), '未確認')}")
    lines.append(f"- **対象部署**: {_single_line(prop.get('targetDept'), '未記載')}")
    services = [str(s) for s in (prop.get("services") or []) if s]
    lines.append(f"- **関連領域**: {' / '.join(services) if services else '未記載'}")
    lines.append("")

    # Inference / Hypothesis section
    pb = prop.get("policyBasis") or {}
    wn = prop.get("whyNow") or {}
    conf = prop.get("confidence") or {}
    lines.append("###### 【推測・仮説（公開情報からの整理）】")
    lines.append("")
    lines.append(f"- **30秒サマリ**: {_single_line(prop.get('summary30'))}")
    lines.append(
        f"- **確度**: {_single_line(conf.get('level'), '未確認')}"
        f"（理由: {_single_line(conf.get('reason'), '未記載')}）"
    )
    lines.append(f"- **なぜ今か（計画・DX）**: {_single_line(wn.get('planDx'))}")
    lines.append(f"- **なぜ今か（予算・入札）**: {_single_line(wn.get('budgetBid'))}")
    lines.append(f"- **政策方針との接続**: {_single_line(pb.get('connectionNote'))}")

    questions = [t for t in (_extract_question_text(q) for q in (prop.get("checkQuestions") or [])) if t]
    lines.append("- **確認質問（ヒアリング項目）**:")
    if questions:
        for idx, q in enumerate(questions, 1):
            lines.append(f"  {idx}. {_single_line(q)}")
    else:
        lines.append("  - 記載なし")

    unknowns = [u for u in (prop.get("unknowns") or []) if isinstance(u, str) and u.strip()]
    lines.append("- **未確認事項**:")
    if unknowns:
        for u in unknowns:
            lines.append(f"  - {_single_line(u)}")
    else:
        lines.append("  - 記載なし")
    lines.append("")

    # Fact / Primary Source section
    refs = prop.get("evidenceRefs") or {}
    plan_refs = list(refs.get("plans") or [])
    budget_refs = list(refs.get("budgets") or [])
    bid_refs = list(refs.get("bids") or [])
    council_refs = list(refs.get("councils") or [])
    ps_map = {
        ps.get("ref"): ps
        for ps in (prop.get("planSources") or [])
        if isinstance(ps, dict) and ps.get("ref")
    }

    lines.append("###### 【事実（根拠原典リンク・公開記録）】")
    lines.append("")
    if _safe_http_url(prop.get("officialUrl")):
        lines.append(
            f"- **代表公式出典**: {_md_link(prop['officialUrl'], '公式出典')}"
            f"（{_spec_label(prop['officialUrl'], 'proposals')}）"
        )

    # Plans
    lines.append(f"- **計画・施政方針原典（{len(plan_refs)}件）**:")
    if not plan_refs:
        lines.append("  - 紐付けなし")
    else:
        for pref in plan_refs:
            if ":" not in str(pref):
                lines.append(f"  - 参照先未確認: {pref}")
                continue
            _, pkey = str(pref).split(":", 1)
            sec = (plan_obj or {}).get(pkey) if isinstance(plan_obj, dict) else None
            if not isinstance(sec, dict):
                lines.append(f"  - 参照先未確認: {pref}")
                continue
            src = ps_map.get(pref)
            is_mayor = pkey == "mayorPolicy"
            k_label = PLAN_KEY_LABELS.get(pkey, pkey)
            page_url = _safe_http_url(sec.get("url"))
            raw_pdf_url = _safe_http_url((src or {}).get("pdfUrl") or sec.get("pdfUrl"))
            pdf_page = None if is_mayor else (src or {}).get("pdfPage")
            printed_page = None if is_mayor else (src or {}).get("printedPage")
            has_pinned = isinstance(pdf_page, int) and not isinstance(pdf_page, bool) and pdf_page >= 1

            link_parts = []
            if has_pinned and raw_pdf_url:
                pinned_url = _build_pdf_page_url(raw_pdf_url, pdf_page)
                pg_text = _format_pdf_page_text(pdf_page, printed_page)
                link_parts.append(f"{_md_link(pinned_url, pg_text)}（{_spec_label(pinned_url, 'plans')}）")
            elif raw_pdf_url and raw_pdf_url != page_url:
                pdf_lbl = "公式PDF（リンクのみ）" if is_mayor else "公式PDF（ページ未特定）"
                link_parts.append(f"{_md_link(raw_pdf_url, pdf_lbl)}（{_spec_label(raw_pdf_url, 'plans')}）")
            if page_url:
                page_lbl = (sec.get("officialTitle") or "施政方針ページ") if is_mayor else f"{k_label}公式ページ"
                link_parts.append(f"{_md_link(page_url, page_lbl)}（{_spec_label(page_url, 'plans')}）")

            title_txt = (
                sec.get("officialTitle")
                if is_mayor
                else (
                    f"目標年次 {_single_line(sec.get('targetYear'), '未確認')} / 改定作業 {_single_line(sec.get('revisionWorkPeriod'), '未確認')}"
                    if pkey == "masterPlanPeriods"
                    else sec.get("title")
                )
            )
            detail_line = f"  - **{k_label}**: {_single_line(title_txt, k_label)}"
            if link_parts:
                detail_line += " — " + " / ".join(link_parts)
            else:
                detail_line += " — 公式URL未登録"
            lines.append(detail_line)
            if src:
                extras = []
                if src.get("quote"):
                    extras.append(f"引用「{_single_line(src['quote'])}」")
                if src.get("note"):
                    extras.append(_single_line(src["note"]))
                if extras:
                    lines.append("    - " + " / ".join(extras))

    # Budgets
    lines.append(f"- **予算原典（{len(budget_refs)}件）**:")
    if not budget_refs:
        lines.append("  - 紐付けなし（該当予算未確認または別事業）")
    else:
        for bref in budget_refs:
            if not isinstance(budget_obj, dict) or budget_obj.get("cityId") != bref:
                lines.append(f"  - 参照先未確認: {bref}")
                continue
            bst = BUDGET_STATUS_LABELS.get(budget_obj.get("status"), str(budget_obj.get("status") or "未確認"))
            b_link = ""
            if _safe_http_url(budget_obj.get("officialUrl")):
                b_link = (
                    f" — {_md_link(budget_obj['officialUrl'], '公式予算資料')}"
                    f"（{_spec_label(budget_obj['officialUrl'], 'budgets', item=budget_obj, budget_items=budget_items_all)}）"
                )
            lines.append(
                f"  - {bst}｜{_single_line(budget_obj.get('title'))}（金額記載: {_single_line(budget_obj.get('amount'), '未確認')}）{b_link}"
            )
            linked_entries = [
                (None, it) for it in (budget_obj.get("items") or [])
                if isinstance(it, dict) and pid in (it.get("proposalIds") or [])
            ]
            for arch in (budget_obj.get("archives") or []):
                if not isinstance(arch, dict):
                    continue
                a_fy = arch.get("fiscalYear") or "過年度"
                for it in (arch.get("items") or []):
                    if isinstance(it, dict) and pid in (it.get("proposalIds") or []):
                        linked_entries.append((a_fy, it))
            for a_fy, it in linked_entries:
                src_url = _safe_http_url(it.get("sourceUrl"))
                pg = it.get("pdfPage")
                if src_url and isinstance(pg, int) and not isinstance(pg, bool) and pg >= 1:
                    item_url = _build_pdf_page_url(src_url, pg)
                    item_link = _md_link(item_url, f"原典PDF p.{pg}")
                elif src_url:
                    item_link = _md_link(src_url, "原典資料")
                else:
                    item_link = "出典URL未確認"
                fy_prefix = f"［FY{a_fy}アーカイブ］" if a_fy else ""
                lines.append(
                    f"    - 事業明細{fy_prefix}: {_single_line(it.get('name'))}｜{_single_line(it.get('amount'), '金額未確認')} — {item_link}"
                )

    # Bids
    lines.append(f"- **入札原典（{len(bid_refs)}件）**:")
    if not bid_refs:
        lines.append("  - 紐付けなし")
    else:
        for bref in bid_refs:
            bid = resolve_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=prop.get("cityId"))
            if not bid:
                lines.append(f"  - 参照先未確認: `{bref}`")
                continue
            spec = _classify_url_specificity(bid.get("officialUrl"), "bids", item=bid)
            spec_lbl = SPECIFICITY_LABELS.get(spec, "URLなし")
            portal_note = f" ※ポータルトップのため管理番号 `{bid.get('controlNo')}` で検索" if spec == "portal" else ""
            ver_prefix = "[原票未照合] " if bid.get("verificationStatus") == "UNVERIFIED" else ""
            lines.append(
                f"  - {ver_prefix}管理番号 `{bid.get('controlNo')}`｜開札日: {_single_line(bid.get('openDate'), '未確認')}"
                f"｜区分: {_single_line(bid.get('category'), '未確認')}"
                f"｜案件名: {_single_line(bid.get('title'))}"
                f"｜落札者: {_single_line(bid.get('winner'), '未確認')}"
                f"｜金額: {_format_bid_amount(bid.get('amount'))}（{_format_amount_basis(bid.get('amountBasis'))}／{_single_line(bid.get('priceBasis'), '税・価格区分未確認')}）"
                f"｜契約: {_format_contract_status(bid.get('contractStatus'))}"
                f" — {_md_link(bid.get('officialUrl'), '入札出典')}（{spec_lbl}）{portal_note}"
            )
            extra_src = _extra_bid_sources_line(bid, "    ")
            if extra_src:
                lines.append(extra_src)

    # Councils
    lines.append(f"- **議会答弁原典（{len(council_refs)}件）**:")
    if not council_refs:
        lines.append("  - 紐付けなし")
    else:
        for cid in council_refs:
            detail = council_detail_by_id.get(cid)
            base = council_idx_by_id.get(cid)
            rec = detail or base
            if not rec:
                lines.append(f"  - 参照先未確認: 議会ID `{cid}`")
                continue
            eff = _effective_council_status(rec)
            st_lbl = COUNCIL_STATUS_LABELS.get(eff, eff)
            answerer = _single_line((detail or {}).get("answererRole"), "未確認")
            prog = _format_progress(rec.get("progressBucket"), rec.get("progress"))
            src_url = (detail or {}).get("officialUrl")
            src_title = (detail or {}).get("sourceTitle")
            if not src_title and detail and detail.get("sources"):
                src_title = detail["sources"][0].get("label")
            if src_url:
                src_part = f"{_md_link(src_url, src_title or '議会出典')}（{_spec_label(src_url, 'council', item=detail)}）"
            else:
                src_part = "出典URL未確認（詳細JSON未読込）"
            lines.append(
                f"  - [{st_lbl}] {_single_line(rec.get('meetingDate'), '会議日未確認')} / "
                f"{_format_session_key(rec.get('sessionKey'))}｜テーマ: {_single_line(rec.get('theme'))}"
                f"｜答弁者: {answerer}｜進捗: {prog} — {src_part}"
            )
            lines.append(f"    - 質問要約: {_single_line(rec.get('questionSummary'))}")
            lines.append(f"    - 答弁要約: {_single_line(rec.get('answerSummary'))}")

    lines.append("")
    return lines


def _render_city_council_summary(city_council_items, council_detail_by_id):
    counts = _council_status_counts(city_council_items)
    lines = [
        "### 直近の議会動向サマリ【事実】",
        "",
        (
            f"- **収録件数**: 計{counts['total']}件"
            f"（答弁確認済 {counts['confirmed']}件 / 質問まで確認 {counts['provisional']}件 / "
            f"題名のみ確認 {counts['unknown']}件 / 答弁なし・取り下げ等 {counts['withdrawn']}件）"
        ),
    ]
    by_session = {}
    for it in city_council_items:
        sk = it.get("sessionKey") or "不明"
        bucket = by_session.setdefault(sk, {"total": 0, "confirmed": 0, "provisional": 0, "unknown": 0, "withdrawn": 0})
        bucket["total"] += 1
        eff = _effective_council_status(it)
        bucket[eff if eff in bucket else "unknown"] += 1

    if by_session:
        sk_parts = []
        for sk in sorted(by_session.keys(), reverse=True):
            b = by_session[sk]
            sk_parts.append(
                f"{_format_session_key(sk)} {b['total']}件"
                f"（確認済{b['confirmed']}・未確認{b['provisional'] + b['unknown']}・取下等{b['withdrawn']}）"
            )
        lines.append("- **会期別内訳**: " + " / ".join(sk_parts))
    lines.append(
        "- ※ 会議録未公表等の会期は答弁未確認を含みます。「検討」は実施決定を意味しません。"
    )

    confirmed = _sort_council_newest(
        [it for it in city_council_items if _effective_council_status(it) == "confirmed"]
    )
    top5 = confirmed[:5]
    lines.append("")
    if not top5:
        lines.append("答弁確認済みの議会記録はまだありません。")
    else:
        lines.append(f"**直近の答弁確認済み記録（最新{len(top5)}件）**:")
        lines.append("")
        for it in top5:
            detail = council_detail_by_id.get(it.get("id"))
            src_url = (detail or {}).get("officialUrl")
            src_title = (detail or {}).get("sourceTitle")
            if not src_title and detail and detail.get("sources"):
                src_title = detail["sources"][0].get("label")
            src_part = (
                f"{_md_link(src_url, src_title or '議会出典')}（{_spec_label(src_url, 'council', item=detail)}）"
                if src_url
                else "出典URL未確認（詳細JSON未読込）"
            )
            prog = _format_progress(it.get("progressBucket"), it.get("progress"))
            lines.append(
                f"- {_single_line(it.get('meetingDate'), '会議日未確認')} / {_format_session_key(it.get('sessionKey'))}"
                f"｜{_single_line(it.get('theme'))}｜進捗: {prog} — {src_part}"
            )
            lines.append(f"  - 答弁要約: {_single_line(it.get('answerSummary'))}")
    lines.append("")
    return lines


def _render_city_bid_summary(city_bids, city_exceptions, city_deleted=None):
    valid_bids = _sort_bids_desc([b for b in city_bids if not _is_bid_flagged(b)])
    verified_cnt = sum(
        1 for b in valid_bids
        if b.get("verificationStatus") in ("VERIFIED", "VERIFIED_CORRECTED")
    )
    unverified_cnt = sum(
        1 for b in valid_bids
        if b.get("verificationStatus") == "UNVERIFIED"
    )
    lines = [
        "### 直近の入札動向サマリ【事実】",
        "",
        (
            f"- **収録件数**: {len(valid_bids)}件（原票照合済 {verified_cnt}件 / 原票未照合 {unverified_cnt}件・"
            "金額は原典記載値のまま・税区分/単位の合算換算なし・0件でも発注なしの証明ではありません）"
        ),
        "",
    ]
    top5 = valid_bids[:5]
    if not top5:
        lines.append("公開入札記録はありません（未公表・取得対象外の可能性があります）。")
    else:
        lines.append(f"**直近の公開入札結果（開札日降順・最新{len(top5)}件）**:")
        lines.append("")
        for b in top5:
            spec = _classify_url_specificity(b.get("officialUrl"), "bids", item=b)
            spec_lbl = SPECIFICITY_LABELS.get(spec, "URLなし")
            portal_note = f" ※管理番号 `{b.get('controlNo')}` で検索" if spec == "portal" else ""
            ver_prefix = "[原票未照合] " if b.get("verificationStatus") == "UNVERIFIED" else ""
            lines.append(
                f"- {ver_prefix}{_single_line(b.get('openDate'), '開札日未確認')}｜管理番号 `{b.get('controlNo')}`"
                f"｜{_single_line(b.get('category'), '区分未確認')}｜{_single_line(b.get('title'))}"
                f"｜落札者: {_single_line(b.get('winner'), '未確認')}"
                f"｜金額: {_format_bid_amount(b.get('amount'))}（{_format_amount_basis(b.get('amountBasis'))}／{_single_line(b.get('priceBasis'), '区分未確認')}）"
                f"｜{_format_contract_status(b.get('contractStatus'))}"
                f" — {_md_link(b.get('officialUrl'), '入札出典')}（{spec_lbl}）{portal_note}"
            )
            extra_src = _extra_bid_sources_line(b, "  ")
            if extra_src:
                lines.append(extra_src)
    if city_exceptions:
        lines.append("")
        lines.append(f"**取得例外・未確認区分（{len(city_exceptions)}件）**:")
        lines.append("")
        for ex in city_exceptions:
            meta_parts = [f"状態: {_format_exception_status(ex.get('status'))}"]
            ch = ex.get("channel")
            if ch:
                meta_parts.append(f"系統: {BID_CHANNEL_LABELS.get(ch, ch)}")
            if ex.get("periodStart") and ex.get("periodEnd"):
                meta_parts.append(f"期間: {ex['periodStart']}〜{ex['periodEnd']}")
            if ex.get("checkedAt"):
                meta_parts.append(f"確認日: {ex['checkedAt']}")
            lines.append(
                f"- [{_single_line(ex.get('category'), '区分不明')}] {_single_line(ex.get('reason'))}"
                f"（{'／'.join(meta_parts)}）"
            )
    deleted_list = list(city_deleted or [])
    if deleted_list:
        lines.append("")
        lines.append(f"**削除履歴（{len(deleted_list)}件）**:")
        lines.append("")
        for dr in deleted_list:
            del_date = f"／削除日: {dr['deletedAt']}" if dr.get("deletedAt") else ""
            lines.append(
                f"- [{_single_line(dr.get('category'), '区分不明')}] {_single_line(dr.get('title'), dr.get('recordKey') or '名称未記載')}"
                f"（{_format_exception_status(dr.get('status') or 'DELETED')}{del_date}）— {_single_line(dr.get('reason'))}"
            )
    lines.append("")
    return lines


def render_brief_markdown(data, city_id=None, generated_at=None, region=None, digest=False):
    """Render public repository data into internal-Copilot-ready Markdown."""
    if city_id in ("", "all", None):
        selected_city = None
    elif city_id in CITY_NAME_MAP:
        selected_city = city_id
    else:
        raise ValueError(f"Unknown cityId: {city_id!r}")

    target_region = (region or "").strip()
    if selected_city:
        target_cities = [(selected_city, CITY_NAME_MAP[selected_city])]
    elif target_region:
        target_cities = [
            (cid, cname) for cid, cname in CITY_ORDER
            if CITY_REGIONS.get(cid) == target_region
        ]
        if not target_cities:
            raise ValueError(f"Unknown region: {target_region!r}")
    else:
        target_cities = list(CITY_ORDER)
    target_ids = {cid for cid, _ in target_cities}

    manifest = data.get("manifest") or {}
    layers = manifest.get("layers") or {}
    plans_items = (data.get("plans") or {}).get("items") or []
    budgets_items = (data.get("budgets") or {}).get("items") or []
    bids_all = (data.get("bids") or {}).get("items") or []
    bids_exceptions = (data.get("bids") or {}).get("exceptions") or []
    bids_deleted = (data.get("bids") or {}).get("deletedRecords") or []
    proposals_all = (data.get("proposals") or {}).get("items") or []
    council_all = (data.get("councilIndex") or {}).get("items") or []
    council_details_map = data.get("councilDetails") or {}

    plan_by_city = {p["cityId"]: p for p in plans_items if isinstance(p, dict) and p.get("cityId")}
    budget_by_city = {b["cityId"]: b for b in budgets_items if isinstance(b, dict) and b.get("cityId")}
    bids_by_rkey, bids_by_cno_list = build_bid_lookup(bids_all)
    council_idx_by_id = {c["id"]: c for c in council_all if isinstance(c, dict) and c.get("id")}
    council_detail_by_id = merge_council_maps(
        data.get("councilIndex"),
        council_details_map,
    )

    target_proposals_all = [p for p in proposals_all if p.get("cityId") in target_ids]
    target_proposals = (
        [p for p in target_proposals_all if not _is_ordered_proposal(p) and p.get("aiState") == "urgent"]
        if digest
        else target_proposals_all
    )
    target_bids = [b for b in bids_all if b.get("cityId") in target_ids and not _is_bid_flagged(b)]
    target_bids_verified = sum(
        1 for b in target_bids
        if b.get("verificationStatus") in ("VERIFIED", "VERIFIED_CORRECTED")
    )
    target_bids_unverified = sum(
        1 for b in target_bids
        if b.get("verificationStatus") == "UNVERIFIED"
    )
    target_councils = [c for c in council_all if c.get("cityId") in target_ids]
    c_stats = _council_status_counts(target_councils)

    new_props = [p for p in target_proposals if not _is_ordered_proposal(p)]
    urgent_props = [p for p in new_props if p.get("aiState") == "urgent"]
    nurture_props = [p for p in new_props if p.get("aiState") != "urgent"]
    ordered_props = [p for p in target_proposals if _is_ordered_proposal(p)]

    gen_ts = generated_at or _current_jst_timestamp()
    base_date = manifest.get("generatedAt") or "未確認"
    layer_dates = " / ".join(
        f"{lbl}: {(layers.get(key) or {}).get('updatedAt') or '未確認'}"
        for key, lbl in [
            ("plans", "計画"),
            ("budgets", "予算"),
            ("bids", "入札"),
            ("proposals", "営業仮説"),
            ("council", "議会"),
        ]
    )
    if selected_city:
        scope_text = f"{CITY_NAME_MAP[selected_city]}（{selected_city}・{len(target_proposals)}仮説）"
    elif target_region:
        suffix = "・急ぎダイジェスト" if digest else ""
        scope_text = f"エリア: {target_region}（{len(target_cities)}自治体・{len(target_proposals)}仮説{suffix}）"
    elif digest:
        scope_text = f"急ぎ仮説ダイジェスト（{len(target_cities)}自治体・急ぎ{len(target_proposals)}仮説）"
    else:
        scope_text = f"全自治体（{len(target_cities)}自治体・全{len(target_proposals)}仮説）"

    lines = [
        "# 自治体営業参謀 公開情報ブリーフ（社内Copilot掛け合わせ用）",
        "",
        f"- **生成日時**: {gen_ts}",
        f"- **データ基準日**: {base_date}（{layer_dates}）",
        f"- **出力範囲**: {scope_text}",
        "- **情報区分**: **公開情報のみ**（自治体公式サイト・公開議会会議録・公開入札結果・公開予算書/計画書のみを収録。社内機密・個人情報・端末内訪問メモは含みません）",
        "",
        "## 使い方（社内Copilotとの掛け合わせ手順）",
        "",
        "1. このMarkdownファイルを社内の商材情報（サービス一覧・強み・導入事例・対象規模など）と一緒に社内Copilotへ読み込ませてください。",
        "2. 公開情報側の「推測・仮説」と「事実（根拠原典リンク・公開記録）」はセクション単位で分離表記しています。社内商材との適合性評価や提案書ドラフト作成時は、必ず原典リンクを照合してください。",
        "3. **既発注・フォロー**区分の仮説は既に落札・発注済みの案件を含みます。新規提案候補へ混入させず、保守・次工程連携フォローとして扱ってください。",
        "4. 議会記録の「検討」は実施決定を意味しません。入札検索0件は発注なしの証明ではなく、入札金額は原典記載値のまま（税区分・単位の合算・換算不可）です。",
        "5. 本資料は**公開情報のみ**で構成されています。社内機密・個人情報を追記したコピーを公開場所（GitHub等）へアップロードしないでください。",
        "",
        "### 社内Copilot投入プロンプト例",
        "",
        "```text",
        "添付した「公開情報ブリーフ（公開情報のみ）」と「自社商材情報」を掛け合わせて、",
        "新規提案候補（急ぎ・仕込み）ごとに以下を整理してください。",
        "※「既発注・フォロー」は新規提案から除外し、保守・次工程フォローとして別表にしてください。",
        "※「事実」と「推測・仮説」を混同せず、必ず原典リンクと未確認事項を残してください。",
        "1. 最も適合する自社商材と提案切り口（根拠となる計画・予算・議会・入札を引用）",
        "2. 初回ヒアリングで確認すべき質問（公開情報の確認質問を自社商材向けに具体化）",
        "3. 競合・既存受注状況および提案リスク（未確認事項・ポータル未直リンク等）",
        "```",
        "",
        "## 全体サマリ（対象範囲）",
        "",
        f"- 対象自治体数: {len(target_cities)}自治体",
        (
            f"- 営業仮説: 計{len(target_proposals)}件"
            f"（新規提案候補 {len(new_props)}件［急ぎ {len(urgent_props)} / 仕込み {len(nurture_props)}］"
            f" / 既発注・フォロー {len(ordered_props)}件）"
        ),
        f"- 公開入札記録: {len(target_bids)}件（うち原票照合済 {target_bids_verified}件 / 原票未照合 {target_bids_unverified}件・実在未確認フラグ除外）",
        (
            f"- 公開議会記録: 計{c_stats['total']}件"
            f"（答弁確認済 {c_stats['confirmed']} / 質問まで確認 {c_stats['provisional']} / "
            f"題名のみ確認 {c_stats['unknown']} / 答弁なし・取り下げ等 {c_stats['withdrawn']}）"
        ),
        "",
        "### 自治体別一覧",
        "",
        "| 自治体 | 新規候補（急ぎ/仕込み） | 既発注・フォロー | 入札件数 | 議会（確認済/計） | 施政方針 | 予算 |",
        "|---|---|---|---:|---:|---|---|",
    ]

    for cid, cname in target_cities:
        cp_list = [p for p in target_proposals if p.get("cityId") == cid]
        c_new = [p for p in cp_list if not _is_ordered_proposal(p)]
        c_urg = sum(1 for p in c_new if p.get("aiState") == "urgent")
        c_nur = len(c_new) - c_urg
        c_ord = len(cp_list) - len(c_new)
        c_bid_cnt = sum(1 for b in target_bids if b.get("cityId") == cid)
        cc = _council_status_counts([c for c in target_councils if c.get("cityId") == cid])
        pl = plan_by_city.get(cid) or {}
        mp_st = POLICY_STATUS_LABELS.get((pl.get("mayorPolicy") or {}).get("status"), "未確認").replace("施政方針: ", "")
        bu = budget_by_city.get(cid) or {}
        bu_st = BUDGET_STATUS_LABELS.get(bu.get("status"), "未確認").replace("予算: ", "")
        lines.append(
            f"| {cname}（`{cid}`） | {len(c_new)}件（{c_urg}/{c_nur}） | {c_ord}件 | "
            f"{c_bid_cnt}件 | {cc['confirmed']}/{cc['total']} | {mp_st} | {bu_st} |"
        )

    lines.append("")

    for idx, (cid, cname) in enumerate(target_cities, 1):
        lines.append("---")
        lines.append("")
        lines.append(f"## {idx}. {cname}（{cid}）")
        lines.append("")
        plan_obj = plan_by_city.get(cid)
        budget_obj = budget_by_city.get(cid)
        lines.extend(_render_plan_budget_block(cid, cname, plan_obj, budget_obj, budgets_items))

        city_props = [p for p in target_proposals if p.get("cityId") == cid]
        city_new = sorted(
            [p for p in city_props if not _is_ordered_proposal(p)],
            key=lambda p: (0 if p.get("aiState") == "urgent" else 1, p.get("id") or ""),
        )
        city_ord = [p for p in city_props if _is_ordered_proposal(p)]

        lines.append(
            f"### 営業仮説一覧（計{len(city_props)}件：新規候補 {len(city_new)}件 / 既発注・フォロー {len(city_ord)}件）"
        )
        lines.append("")
        lines.append("#### 新規提案候補（急ぎ・仕込み）")
        lines.append("")
        if not city_new:
            lines.append("該当なし（本自治体の登録仮説は既発注・フォロー枠のみです）。")
            lines.append("")
        else:
            for prop in city_new:
                lines.extend(
                    _render_proposal_block(
                        prop, plan_obj, budget_obj, budgets_items, bids_by_rkey, bids_by_cno_list, council_idx_by_id, council_detail_by_id
                    )
                )

        lines.append("#### 既発注・フォロー（新規提案候補から除外）")
        lines.append("")
        lines.append(
            "> **【既発注分離明示】** 以下の仮説は既に落札・発注済みの案件を含むため、新規提案候補から分離しています。保守・次年度更新・未発注次工程の確認フォローとして扱ってください。"
        )
        lines.append("")
        if not city_ord:
            lines.append("該当なし。")
            lines.append("")
        else:
            for prop in city_ord:
                lines.extend(
                    _render_proposal_block(
                        prop, plan_obj, budget_obj, budgets_items, bids_by_rkey, bids_by_cno_list, council_idx_by_id, council_detail_by_id
                    )
                )

        if not digest:
            city_councils = [c for c in target_councils if c.get("cityId") == cid]
            lines.extend(_render_city_council_summary(city_councils, council_detail_by_id))

            city_bids = [b for b in bids_all if b.get("cityId") == cid]
            city_exceptions = [ex for ex in bids_exceptions if ex.get("cityId") == cid]
            city_deleted = [dr for dr in bids_deleted if dr.get("cityId") == cid]
            lines.extend(_render_city_bid_summary(city_bids, city_exceptions, city_deleted))

    return "\n".join(lines).rstrip() + "\n"


def check_brief_markdown(md_text, data, city_id=None):
    """Validate generated brief Markdown and return a list of error strings."""
    errors = []
    if city_id in ("", "all", None):
        target_ids = set(CITY_IDS)
    elif city_id in CITY_NAME_MAP:
        target_ids = {city_id}
    else:
        return [f"unknown cityId: {city_id!r}"]

    proposals = [
        p for p in ((data.get("proposals") or {}).get("items") or [])
        if p.get("cityId") in target_ids
    ]

    # 1. Header metadata & usage
    for required in ("生成日時", "データ基準日", "使い方", "社内Copilot", "商材情報", "公開情報のみ"):
        if required not in md_text:
            errors.append(f"missing required header/usage marker: {required}")

    # 2. All expected proposals present
    for p in proposals:
        pid = p.get("id")
        if f"`{pid}`" not in md_text:
            errors.append(f"missing proposal id: {pid}")

    # 3. Fact/inference separation count matches proposals
    inf_cnt = md_text.count("###### 【推測・仮説（公開情報からの整理）】")
    fact_cnt = md_text.count("###### 【事実（根拠原典リンク・公開記録）】")
    if inf_cnt != len(proposals):
        errors.append(f"inference section count {inf_cnt} != expected {len(proposals)}")
    if fact_cnt != len(proposals):
        errors.append(f"fact section count {fact_cnt} != expected {len(proposals)}")

    # 4. Already-ordered separation check (every ordered proposal must sit under ordered heading)
    current_group = None
    for line in md_text.splitlines():
        if line.startswith("#### 新規提案候補（急ぎ・仕込み）"):
            current_group = "new"
        elif line.startswith("#### 既発注・フォロー（新規提案候補から除外）"):
            current_group = "ordered"
        elif line.startswith("##### ["):
            m = re.search(r"\(`([^`]+)`\)\s*$", line)
            if m:
                pid = m.group(1)
                prop = next((x for x in proposals if x.get("id") == pid), None)
                if prop:
                    is_ord = _is_ordered_proposal(prop)
                    if is_ord and current_group != "ordered":
                        errors.append(f"ordered proposal {pid} placed under group={current_group!r}")
                    if not is_ord and current_group != "new":
                        errors.append(f"new proposal {pid} placed under group={current_group!r}")
    if any(_is_ordered_proposal(p) for p in proposals) and "【既発注分離明示】" not in md_text:
        errors.append("missing 【既発注分離明示】 callout")

    # 5. Markdown links validity + no #page= on mayorPolicy links
    links = MD_LINK_RE.findall(md_text)
    if not links:
        errors.append("no markdown links found")
    for label, url in links:
        if any(ch.isspace() for ch in url):
            errors.append(f"markdown link URL contains whitespace: {url!r}")
        if not _safe_http_url(url):
            errors.append(f"invalid markdown link URL: {url!r} (label={label!r})")
    for line in md_text.splitlines():
        if "**施政方針**:" in line and "#page=" in line:
            errors.append(f"mayorPolicy line must not contain #page=: {line}")

    # 6. Forbidden internal tokens and internalNote values
    for tok in FORBIDDEN_VISIBLE_TOKENS:
        if tok in md_text:
            errors.append(f"forbidden internal token leaked: {tok!r}")
    for p in proposals:
        inote = str(p.get("internalNote") or "").strip()
        if len(inote) >= 8 and inote in md_text:
            errors.append(f"internalNote leaked for proposal {p.get('id')}")

    # 7. City summaries present
    for cid in sorted(target_ids):
        cname = CITY_NAME_MAP[cid]
        if f"（{cid}）" not in md_text or cname not in md_text:
            errors.append(f"missing city section for {cname} ({cid})")
    if md_text.count("### 直近の議会動向サマリ【事実】") != len(target_ids):
        errors.append("council trend summary count mismatch")
    if md_text.count("### 直近の入札動向サマリ【事実】") != len(target_ids):
        errors.append("bid trend summary count mismatch")

    return errors


def main():
    parser = argparse.ArgumentParser(
        description="Export public municipal brief data as Markdown for internal Copilot matching."
    )
    parser.add_argument("--root", default=str(ROOT), help="Repository root directory")
    parser.add_argument(
        "--city",
        default="all",
        help="Target cityId (e.g. ageo) or 'all' for all municipalities (default: all)",
    )
    parser.add_argument(
        "--region",
        default="",
        help="Filter municipalities by region defined in config/app-meta.json (e.g. 西部)",
    )
    parser.add_argument(
        "--digest",
        action="store_true",
        help="Export urgent-proposal digest only (omits non-urgent proposals and council/bid trend blocks)",
    )
    parser.add_argument(
        "-o",
        "--output",
        default="",
        help="Output Markdown file path (default: stdout)",
    )
    parser.add_argument(
        "--generated-at",
        default="",
        help="Override generated-at timestamp string",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Validate generated Markdown (all proposals, link format, ordered separation, no leaks)",
    )
    args = parser.parse_args()

    try:
        city_arg = None if args.city in ("", "all") else args.city
        data = load_repo_data(root=pathlib.Path(args.root), city_id=city_arg)
        md = render_brief_markdown(
            data,
            city_id=city_arg,
            generated_at=args.generated_at or None,
            region=args.region or None,
            digest=args.digest,
        )
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(2)

    if args.check:
        errors = check_brief_markdown(md, data, city_id=city_arg)
        if errors:
            for err in errors:
                print(f"FAIL: {err}", file=sys.stderr)
            sys.exit(1)

    if args.output:
        out_path = pathlib.Path(args.output)
        atomic_write_text(out_path, md, encoding="utf-8")
        target_count = len(
            [
                p for p in ((data.get("proposals") or {}).get("items") or [])
                if (not city_arg or p.get("cityId") == city_arg)
            ]
        )
        print(
            f"OK exported={out_path} city={city_arg or 'all'} proposals={target_count} bytes={len(md.encode('utf-8'))}",
            file=sys.stderr,
        )
    else:
        if args.check:
            target_count = len(
                [
                    p for p in ((data.get("proposals") or {}).get("items") or [])
                    if (not city_arg or p.get("cityId") == city_arg)
                ]
            )
            link_count = len(MD_LINK_RE.findall(md))
            print(
                f"OK check city={city_arg or 'all'} proposals={target_count} links={link_count} bytes={len(md.encode('utf-8'))}"
            )
        else:
            sys.stdout.write(md)


if __name__ == "__main__":
    main()
