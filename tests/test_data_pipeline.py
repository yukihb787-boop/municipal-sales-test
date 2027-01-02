import collections
import importlib.util
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


def _has_pdf_text_extractor():
    """Return True when real-PDF verification can extract text and page counts."""
    return bool(
        (shutil.which("pdftotext") and shutil.which("pdfinfo"))
        or importlib.util.find_spec("pypdf") is not None
    )


sys.path.insert(0, str(ROOT / "scripts"))
from analyze_impact import (  # noqa: E402
    analyze_impact,
    build_review_queue_summary,
    load_snapshot_from_dir as load_impact_snapshot,
    merge_review_queue,
    migrate_review_queue,
)
from app_meta import (  # noqa: E402
    APP_META,
    CITY_IDS,
    CITY_NAMES as CITY_NAME_MAP,
    FORBIDDEN_DEBUG_TOKENS,
    FORBIDDEN_VISIBLE_TOKENS,
    classify_url_specificity,
)
from atomic_io import StagingBatch, atomic_write_text  # noqa: E402
from bids_loader import (  # noqa: E402
    BIDS_DETAIL_FORMAT,
    BIDS_DETAIL_SCHEMA_VERSION,
    BIDS_INDEX_FORMAT,
    DETAIL_STORAGE_FIELDS as BID_DETAIL_STORAGE_FIELDS,
    INDEX_FIELDS_SET as BID_INDEX_FIELDS_SET,
    load_bids_index_only,
    load_bids_merged,
    split_bids_payload,
)
from build_app_meta import build_app_meta  # noqa: E402
from build_council_data import (  # noqa: E402
    INDEX_FIELDS,
    PUBLIC_FIELDS,
    convert,
    make_council_id,
    main as build_council_main,
)
from build_ledger import build_ledger, default_next_check_at  # noqa: E402
from check_freshness import check_freshness  # noqa: E402
from check_pwa_cache import check_pwa_consistency, check_pwa_diff  # noqa: E402
from council_loader import (  # noqa: E402
    COUNCIL_DETAIL_FORMAT,
    COUNCIL_DETAIL_SCHEMA_VERSION,
    DETAIL_FIELDS,
    build_delta_city_payload,
    is_delta_city_payload,
    load_merged_council_by_city,
)
from diff_report import compute_diff, load_snapshot_from_dir, render_markdown  # noqa: E402
from sync_source_snapshots import sync_source_snapshots  # noqa: E402
from verify_plan_pages import verify_plan_pages  # noqa: E402
MD_LINK_RE = re.compile(r"\[([^\]]*)\]\(([^)]+)\)")


def run_brief_md_cli(root=ROOT, city=None, region=None, digest=False, generated_at=None, output=None, check=False):
    cmd = ["node", str(ROOT / "scripts" / "export_brief_md.mjs"), "--root", str(root)]
    if city:
        cmd.extend(["--city", str(city)])
    if region:
        cmd.extend(["--region", str(region)])
    if digest:
        cmd.append("--digest")
    if generated_at:
        cmd.extend(["--generated-at", str(generated_at)])
    if output:
        cmd.extend(["--output", str(output)])
    if check:
        cmd.append("--check")
    return subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
from patch_bids import patch_bids  # noqa: E402
from patch_council_session import patch_council_session  # noqa: E402
from sync_manifest import build_manifest, sync_manifest  # noqa: E402
from validate_data import (  # noqa: E402
    BLOCKED_BID_VERIFICATION_STATUSES,
    FORBIDDEN_BID_URL_TOKENS,
    FORBIDDEN_VISIBLE_TOKENS,
    VALID_BID_AMOUNT_BASES,
    VALID_PASCO_FIELDS,
    VALID_PRODUCT_CATEGORIES,
    VALID_PRODUCT_PRIORITIES,
    match_product_keywords,
    validate,
    write_baseline,
)


def sample(**overrides):
    item = {
        "id": "ageo_test_1", "cityId": "ageo", "meetingDate": "2026-09-16",
        "session": "令和8年9月定例会", "category": "general-question",
        "theme": "樹木管理", "questionSummary": "質問", "answerSummary": "答弁",
        "answererRole": "部長", "stance": "推進", "progress": "検討中",
        "pascoFields": ["環境保全"], "facts": [], "unknowns": [],
        "officialUrl": "https://example.lg.jp/", "sourceTitle": "公式",
        "retrievedAt": "2026-12-27T00:00:00+09:00", "status": "confirmed",
        "inferences": ["内部メモ"], "contentHash": "sha256:x",
    }
    item.update(overrides)
    return item


def _council_counts(items, city_ids=None):
    by_status = dict(collections.Counter(i["status"] for i in items))
    by_session = dict(sorted(collections.Counter(i["sessionKey"] for i in items).items()))
    out = {"total": len(items), "byStatus": by_status, "bySessionKey": by_session}
    if city_ids is not None:
        out["byCity"] = {cid: sum(1 for i in items if i["cityId"] == cid) for cid in city_ids}
    return out


def sync_synthetic_manifest(root, updated_at=None):
    """Recompute data/manifest.json and council counts inside a synthetic fixture repo."""
    root = pathlib.Path(root)
    idx_path = root / "data/council/index.json"
    idx = json.loads(idx_path.read_text(encoding="utf-8"))
    city_ids = [c["cityId"] for c in idx["cities"]]
    all_items = []
    for c in idx["cities"]:
        cid = c["cityId"]
        dp = root / f"data/council/{cid}.json"
        det = json.loads(dp.read_text(encoding="utf-8"))
        det["counts"] = _council_counts(det["items"])
        dp.write_text(json.dumps(det, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        all_items.extend(det["items"])
    idx_items = [{k: it.get(k) for k in INDEX_FIELDS} for it in all_items]
    idx["items"] = idx_items
    idx["counts"] = _council_counts(idx_items, city_ids=city_ids)
    if updated_at:
        idx["updatedAt"] = updated_at
    idx_path.write_text(json.dumps(idx, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    layers = {}
    dates = []
    for name, freq in (
        ("plans", "年1回〜数年"),
        ("budgets", "年4回"),
        ("bids", "月2回"),
        ("proposals", "月1回・随時"),
    ):
        d = json.loads((root / f"data/{name}.json").read_text(encoding="utf-8"))
        layers[name] = {"updatedAt": d["updatedAt"], "frequency": freq, "count": len(d["items"])}
        dates.append(d["updatedAt"])
    dates.append(idx["updatedAt"])
    layers["council"] = {
        "updatedAt": idx["updatedAt"],
        "frequency": "定例会ごと",
        "count": len(idx_items),
        "byStatus": idx["counts"]["byStatus"],
        "byCity": idx["counts"]["byCity"],
        "bySessionKey": idx["counts"]["bySessionKey"],
    }
    manifest = {"version": "3.0.0", "generatedAt": max(dates), "layers": layers}
    (root / "data/manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
    )
    return manifest


def build_synthetic_repo(root=None, base_date="2026-12-29"):
    """Create a minimal, self-contained, validate()-clean repository fixture."""
    tmp = pathlib.Path(root) if root else pathlib.Path(tempfile.mkdtemp(prefix="syn_repo_"))
    for sub in ("data/council", "state", "config"):
        (tmp / sub).mkdir(parents=True, exist_ok=True)

    cities = [("kasukabe", "春日部市"), ("ageo", "上尾市")]
    city_ids = [c[0] for c in cities]

    plans = {
        "updatedAt": base_date,
        "items": [
            {
                "cityId": "kasukabe",
                "name": "春日部市",
                "officialUrl": "https://www.city.kasukabe.lg.jp/",
                "comprehensivePlan": {
                    "title": "春日部市総合振興計画",
                    "url": "https://www.city.kasukabe.lg.jp/plan/",
                    "pdfUrl": "https://www.city.kasukabe.lg.jp/plan/comp.pdf",
                    "retrievedAt": base_date,
                    "summary": "インフラ老朽化対策と防災力強化。",
                    "sources": [{"label": "総合計画PDF", "url": "https://www.city.kasukabe.lg.jp/plan/comp.pdf"}],
                },
                "dxPlan": {
                    "title": "春日部市DX推進計画",
                    "url": "https://www.city.kasukabe.lg.jp/dx/",
                    "pdfUrl": "https://www.city.kasukabe.lg.jp/dx/dx.pdf",
                    "retrievedAt": base_date,
                    "summary": "業務効率化とデータ活用を推進。",
                    "sources": [{"label": "DX計画PDF", "url": "https://www.city.kasukabe.lg.jp/dx/dx.pdf"}],
                },
                "mayorPolicy": {
                    "mayorName": "テスト市長A",
                    "status": "CONFIRMED",
                    "url": "https://www.city.kasukabe.lg.jp/mayor/policy.html",
                    "pdfUrl": "https://www.city.kasukabe.lg.jp/mayor/policy.pdf",
                    "retrievedAt": base_date,
                    "keyPillars": ["防災・減災", "道路維持管理"],
                },
            },
            {
                "cityId": "ageo",
                "name": "上尾市",
                "officialUrl": "https://www.city.ageo.lg.jp/",
                "comprehensivePlan": {
                    "title": "上尾市総合計画",
                    "url": "https://www.city.ageo.lg.jp/plan/",
                    "pdfUrl": "https://www.city.ageo.lg.jp/plan/comp.pdf",
                    "retrievedAt": base_date,
                    "summary": "上下水道と都市基盤の維持更新。",
                    "sources": [{"label": "総合計画PDF", "url": "https://www.city.ageo.lg.jp/plan/comp.pdf"}],
                },
                "dxPlan": {
                    "title": "上尾市DX計画",
                    "url": "https://www.city.ageo.lg.jp/dx/",
                    "pdfUrl": "https://www.city.ageo.lg.jp/dx/dx.pdf",
                    "retrievedAt": base_date,
                    "summary": "デジタル技術を活用した行政サービス。",
                    "sources": [{"label": "DX計画PDF", "url": "https://www.city.ageo.lg.jp/dx/dx.pdf"}],
                },
                "mayorPolicy": {
                    "mayorName": "テスト市長B",
                    "status": "CONFIRMED",
                    "url": "https://www.city.ageo.lg.jp/mayor/policy.html",
                    "pdfUrl": None,
                    "verificationNote": "HTML本文のみ確認（PDF未公表）。",
                    "retrievedAt": base_date,
                    "keyPillars": ["市民安全", "行政DX"],
                },
            },
        ],
    }

    budgets = {
        "updatedAt": base_date,
        "items": [
            {
                "cityId": "kasukabe",
                "fiscalYear": "2026",
                "name": "春日部市",
                "title": "令和8年度 当初予算",
                "amount": "100,000千円",
                "note": "道路・下水道維持管理を含む。",
                "officialUrl": "https://www.city.kasukabe.lg.jp/budget/",
                "sources": [{"label": "予算概要PDF", "url": "https://www.city.kasukabe.lg.jp/budget/r8.pdf"}],
                "items": [
                    {
                        "id": "bud_kasukabe_2026_road_life",
                        "name": "道路橋梁長寿命化事業",
                        "amount": "22,000千円",
                        "sourceUrl": "https://www.city.kasukabe.lg.jp/budget/r8.pdf",
                        "proposalIds": ["kasukabe_road_ordered"],
                    },
                    {
                        "id": "bud_kasukabe_2026_inland_hazard",
                        "name": "内水ハザードマップ更新事業",
                        "amount": "15,000千円",
                        "sourceUrl": "https://www.city.kasukabe.lg.jp/budget/r8.pdf",
                        "proposalIds": ["kasukabe_hazard_urgent"],
                    },
                ],
            },
            {
                "cityId": "ageo",
                "fiscalYear": "2026",
                "name": "上尾市",
                "title": "令和8年度 当初予算",
                "amount": "80,000千円",
                "note": "下水道・DX事業を含む。",
                "officialUrl": "https://www.city.ageo.lg.jp/budget/",
                "sources": [{"label": "予算概要PDF", "url": "https://www.city.ageo.lg.jp/budget/r8.pdf"}],
                "items": [
                    {
                        "id": "bud_ageo_2026_urban_survey",
                        "name": "都市計画基礎調査事業",
                        "amount": "12,000千円",
                        "sourceUrl": "https://www.city.ageo.lg.jp/budget/r8.pdf",
                        "proposalIds": ["ageo_urban_nurture"],
                    }
                ],
            },
        ],
    }

    bids = {
        "updatedAt": base_date,
        "reconciledAt": base_date,
        "items": [
            {
                "recordKey": "設計・調査・測量|春日部市|900001",
                "controlNo": "900001",
                "cityId": "kasukabe",
                "category": "設計・調査・測量",
                "openDate": "2026-12-10",
                "title": "春日部市道路台帳更新業務委託",
                "office": "春日部市 道路管理課",
                "winner": "サンプル航測株式会社",
                "amount": 22000000,
                "amountBasis": "total",
                "priceBasis": "落札金額 22,000千円（税込）",
                "contractStatus": "CONTRACT_AMOUNT_RECORDED",
                "directLinkStatus": "direct_pdf_verified",
                "directLinkReason": "公式入札結果PDFを確認",
                "verificationStatus": "VERIFIED",
                "officialUrl": "https://www.city.kasukabe.lg.jp/bids/900001.pdf",
                "sources": [{"label": "入札結果PDF", "url": "https://www.city.kasukabe.lg.jp/bids/900001.pdf", "specificity": "direct"}],
                "participants": [{"name": "サンプル航測株式会社", "amount": 22000000}],
            },
            {
                "recordKey": "物品|春日部市|900002",
                "controlNo": "900002",
                "cityId": "kasukabe",
                "category": "物品",
                "openDate": "2026-12-12",
                "title": "庁用パソコン賃貸借（月額）",
                "office": "春日部市 情報課",
                "winner": "サンプルリース株式会社",
                "amount": 350000,
                "amountBasis": "monthly",
                "priceBasis": "月額 350千円",
                "contractStatus": "UNKNOWN",
                "directLinkStatus": "portal_only",
                "directLinkReason": "電子入札ポータルトップのみ",
                "verificationStatus": "VERIFIED",
                "officialUrl": "https://ebidjk2.ebid2.pref.saitama.lg.jp/",
                "sources": [{"label": "電子入札ポータル", "url": "https://ebidjk2.ebid2.pref.saitama.lg.jp/", "specificity": "portal"}],
                "participants": [{"name": "サンプルリース株式会社", "amount": 350000}],
            },
            {
                "recordKey": "設計・調査・測量|上尾市|900003",
                "controlNo": "900003",
                "cityId": "ageo",
                "category": "設計・調査・測量",
                "openDate": "2026-12-15",
                "title": "上尾市都市計画図修正単価業務",
                "office": "上尾市 都市計画課",
                "winner": "サンプル測量株式会社",
                "amount": 5000000,
                "amountBasis": "unit",
                "priceBasis": "単価契約",
                "contractStatus": "UNKNOWN",
                "directLinkStatus": "list_page_verified",
                "directLinkReason": "公式入札一覧ページ確認",
                "verificationStatus": "VERIFIED_CORRECTED",
                "officialUrl": "https://www.city.ageo.lg.jp/bids/index.html",
                "sources": [{"label": "入札一覧", "url": "https://www.city.ageo.lg.jp/bids/index.html", "specificity": "list"}],
                "participants": [{"name": "サンプル測量株式会社", "amount": 5000000}],
            },
        ],
        "exceptions": [],
    }

    kasukabe_council = [
        {
            "id": "kasukabe_20260910_aaaaaaaaaa",
            "cityId": "kasukabe",
            "meetingDate": "2026-09-10",
            "session": "令和8年9月定例会",
            "sessionKey": "2026-09",
            "category": "general-question",
            "theme": "道路台帳の整備について",
            "questionSummary": "道路台帳の更新頻度を質問。",
            "answerSummary": "計画的に更新を検討している。",
            "answererRole": "道路管理部長",
            "stance": "推進",
            "progress": "検討中",
            "progressBucket": "検討",
            "pascoFields": ["インフラ管理"],
            "facts": ["更新を検討"],
            "unknowns": [],
            "closed": None,
            "officialUrl": "https://www.kasukabe-shigikai.jp/voices/20260910",
            "sources": [{"kind": "minutes", "specificity": "direct", "url": "https://www.kasukabe-shigikai.jp/voices/20260910", "label": "会議録"}],
            "sourceTitle": "春日部市議会会議録",
            "retrievedAt": f"{base_date}T10:00:00+09:00",
            "status": "confirmed",
        },
        {
            "id": "kasukabe_20261205_bbbbbbbbbb",
            "cityId": "kasukabe",
            "meetingDate": "2026-12-05",
            "session": "令和8年12月定例会",
            "sessionKey": "2026-12",
            "category": "general-question",
            "theme": "内水ハザードマップ更新について",
            "questionSummary": "浸水想定の更新時期を質問。",
            "answerSummary": "質問取り下げのため答弁なし。",
            "answererRole": "未確認",
            "stance": "未確認",
            "progress": "未確認",
            "progressBucket": "未確認",
            "pascoFields": ["防災・減災"],
            "facts": [],
            "unknowns": ["質問取り下げのため答弁なし"],
            "closed": "withdrawn",
            "officialUrl": "https://www.kasukabe-shigikai.jp/g07_Shitsumon.asp",
            "sources": [{"kind": "question_notice", "specificity": "list", "url": "https://www.kasukabe-shigikai.jp/g07_Shitsumon.asp", "label": "通告"}],
            "sourceTitle": "春日部市議会通告",
            "retrievedAt": f"{base_date}T10:00:00+09:00",
            "status": "provisional",
        },
    ]
    ageo_council = [
        {
            "id": "ageo_20260915_cccccccccc",
            "cityId": "ageo",
            "meetingDate": "2026-09-15",
            "session": "令和8年9月定例会",
            "sessionKey": "2026-09",
            "category": "general-question",
            "theme": "都市計画基礎調査とGIS活用",
            "questionSummary": "基礎調査データの活用方針を質問。",
            "answerSummary": "庁内GISでの連携を推進する。",
            "answererRole": "都市整備部長",
            "stance": "推進",
            "progress": "推進",
            "progressBucket": "推進・進行",
            "pascoFields": ["国土管理", "DX・分析"],
            "facts": ["庁内GIS連携を推進"],
            "unknowns": [],
            "closed": None,
            "officialUrl": "https://ssp.kaigiroku.net/tenant/ageo/SpMinuteView.html?1",
            "sources": [{"kind": "minutes", "specificity": "direct", "url": "https://ssp.kaigiroku.net/tenant/ageo/SpMinuteView.html?1", "label": "会議録"}],
            "sourceTitle": "上尾市議会会議録",
            "retrievedAt": f"{base_date}T10:00:00+09:00",
            "status": "confirmed",
        },
        {
            "id": "ageo_20261208_dddddddddd",
            "cityId": "ageo",
            "meetingDate": "2026-12-08",
            "session": "令和8年12月定例会",
            "sessionKey": "2026-12",
            "category": "general-question",
            "theme": "下水道管路の空洞対策について",
            "questionSummary": "管路点検と空洞調査の予定を質問。",
            "answerSummary": "",
            "answererRole": "未確認",
            "stance": "未確認",
            "progress": "未確認",
            "progressBucket": "未確認",
            "pascoFields": ["インフラ管理"],
            "facts": [],
            "unknowns": ["答弁未公表"],
            "closed": None,
            "officialUrl": "https://www.city.ageo.lg.jp/site/shigikai/062116012107.html",
            "sources": [{"kind": "question_notice", "specificity": "list", "url": "https://www.city.ageo.lg.jp/site/shigikai/062116012107.html", "label": "通告"}],
            "sourceTitle": "上尾市議会通告",
            "retrievedAt": f"{base_date}T10:00:00+09:00",
            "status": "provisional",
        },
    ]

    proposals = {
        "updatedAt": base_date,
        "items": [
            {
                "id": "kasukabe_road_ordered",
                "cityId": "kasukabe",
                "aiState": "ordered_follow",
                "isAlreadyOrdered": True,
                "title": "春日部市 道路台帳更新フォロー",
                "targetDept": "道路管理課",
                "services": ["道路台帳"],
                "keywords": ["道路台帳", "橋梁"],
                "summary30": "道路台帳更新業務（900001）が既発注であり、22,000千円の契約実績を踏まえ次期更改を確認する。",
                "confidence": {"level": "高", "reason": "入札900001と予算22,000千円が整合。"},
                "lastVerifiedAt": base_date,
                "officialUrl": "https://www.city.kasukabe.lg.jp/plan/comp.pdf",
                "policyBasis": {
                    "status": "CONFIRMED",
                    "policySummary": "道路維持管理を重点施策として記載。",
                    "connectionNote": "道路台帳更新（900001・22,000千円）が進行中。",
                },
                "whyNow": {
                    "planDx": "総合振興計画で老朽化対策を推進。",
                    "budgetBid": "令和8年度予算22,000千円、落札900001（22,000千円）。",
                },
                "checkQuestions": [
                    {
                        "id": "kasukabe_road_ordered_q01",
                        "text": "次回台帳更新の仕様変更はどの業務で負荷になりそうですか？",
                        "targetIssue": "仕様変更に伴う台帳更新負荷",
                        "productIds": ["pk_001"],
                        "followUp": "「負荷が大きい」と言われたら → 対象業務と件数を確認する。／「問題ない」と言われたら → 更新時期を事実確認する。",
                    },
                    {
                        "id": "kasukabe_road_ordered_q02",
                        "text": "橋梁点検データとの照合は今どう進めていますか？",
                        "targetIssue": "点検データと台帳の分断",
                        "productIds": ["pk_001", "pk_002"],
                        "followUp": "「手間がかかる」と言われたら → 受け渡し形式を確認する。／「問題ない」と言われたら → 次回点検時期を事実確認する。",
                    },
                    {
                        "id": "kasukabe_road_ordered_q03",
                        "text": "来年度予算要求の根拠資料作りで時間がかかる箇所はありますか？",
                        "targetIssue": "予算要求資料の集計負荷",
                        "productIds": ["pk_001"],
                        "followUp": "「時間がかかる」と言われたら → どの資料を突合しているか確認する。／「回っている」と言われたら → 要求時期を事実確認する。",
                    },
                ],
                "unknowns": ["次期発注時期"],
                "internalNote": "検証メモテスト用ノート",
                "evidenceRefs": {
                    "bids": ["900001"],
                    "councils": ["kasukabe_20260910_aaaaaaaaaa"],
                    "plans": ["kasukabe:comprehensivePlan", "kasukabe:mayorPolicy"],
                    "budgets": ["kasukabe"],
                },
                "planSources": [
                    {"ref": "kasukabe:comprehensivePlan", "pdfPage": 3, "printedPage": "3", "quote": "インフラ老朽化対策", "note": "該当頁"},
                    {"ref": "kasukabe:mayorPolicy", "pdfPage": None, "printedPage": None, "quote": None, "note": "リンクのみ"},
                ],
            },
            {
                "id": "kasukabe_hazard_urgent",
                "cityId": "kasukabe",
                "aiState": "urgent",
                "isAlreadyOrdered": False,
                "title": "春日部市 内水ハザードマップ更新",
                "targetDept": "河川課",
                "services": ["内水ハザードマップ"],
                "keywords": ["内水ハザード", "浸水想定"],
                "summary30": "内水ハザードマップ更新事業（15,000千円）が予算計上されており、更新仕様の確認を急ぐ。",
                "confidence": {"level": "中", "reason": "予算は確認済だが発注仕様が未公表。"},
                "lastVerifiedAt": base_date,
                "officialUrl": "https://www.city.kasukabe.lg.jp/dx/dx.pdf",
                "policyBasis": {
                    "status": "CONFIRMED",
                    "policySummary": "防災・減災を重点柱に掲げる。",
                    "connectionNote": "15,000千円の予算明細を確認。",
                },
                "whyNow": {
                    "planDx": "DX推進計画と防災方針が連動。",
                    "budgetBid": "令和8年度予算15,000千円。",
                },
                "checkQuestions": [
                    {
                        "id": "kasukabe_hazard_urgent_q01",
                        "text": "内水シミュレーションの前提資料は今どう共有していますか？",
                        "targetIssue": "前提資料の部署間共有負荷",
                        "productIds": ["pk_002"],
                        "followUp": "「共有が大変」と言われたら → 部署と形式を確認する。／「問題ない」と言われたら → 更新時期を事実確認する。",
                    },
                ],
                "unknowns": ["公募時期"],
                "internalNote": "",
                "evidenceRefs": {
                    "bids": [],
                    "councils": [],
                    "plans": ["kasukabe:dxPlan"],
                    "budgets": ["kasukabe"],
                },
                "planSources": [
                    {"ref": "kasukabe:dxPlan", "pdfPage": 5, "printedPage": "5", "quote": "データ活用を推進", "note": "該当頁"},
                ],
            },
            {
                "id": "ageo_urban_nurture",
                "cityId": "ageo",
                "aiState": "nurture",
                "isAlreadyOrdered": False,
                "title": "上尾市 都市計画基礎調査GIS連携",
                "targetDept": "都市計画課",
                "services": ["都市計画基礎調査", "GIS"],
                "keywords": ["都市計画基礎調査", "庁内GIS"],
                "summary30": "議会で庁内GIS連携の推進が答弁されており、次期基礎調査（12,000千円）の仕様動向を追う。",
                "confidence": {"level": "中", "reason": "施政方針PDF未公表のため中評価。"},
                "lastVerifiedAt": base_date,
                "officialUrl": "https://www.city.ageo.lg.jp/plan/comp.pdf",
                "policyBasis": {
                    "status": "CONFIRMED",
                    "policySummary": "市民安全と行政DXを推進。",
                    "connectionNote": "議会答弁で庁内GIS連携を確認。",
                },
                "whyNow": {
                    "planDx": "総合計画で都市基盤の更新を掲げる。",
                    "budgetBid": "予算明細12,000千円を確認。",
                },
                "checkQuestions": [
                    {
                        "id": "ageo_urban_nurture_q01",
                        "text": "基礎調査データの受け渡しや更新は今どう進めていますか？",
                        "targetIssue": "基礎調査データの受け渡し・更新負荷",
                        "productIds": ["pk_003", "pk_004"],
                        "followUp": "「手間がかかる」と言われたら → データ形式と件数を確認する。／「問題ない」と言われたら → 次回更新時期を事実確認する。",
                    },
                ],
                "unknowns": ["庁内GISの更新時期"],
                "internalNote": "",
                "evidenceRefs": {
                    "bids": [],
                    "councils": ["ageo_20260915_cccccccccc", "ageo_20261208_dddddddddd"],
                    "plans": ["ageo:mayorPolicy"],
                    "budgets": ["ageo"],
                },
                "planSources": [
                    {"ref": "ageo:mayorPolicy", "pdfPage": None, "printedPage": None, "quote": None, "note": "PDF未公表のためリンクのみ"},
                ],
            },
        ],
        "exceptions": [],
    }

    pk_items = [
        {
            "id": "pk_001",
            "name": "道路台帳の整備・更新",
            "categories": ["道路・交通", "GIS・情報システム"],
            "officialListed": True,
            "keywords": ["道路台帳", "道路図"],
            "priority": "重点",
            "sourceId": "test_src",
        },
        {
            "id": "pk_002",
            "name": "路面下空洞調査",
            "categories": ["道路・交通"],
            "officialListed": False,
            "keywords": ["路面下空洞", "空洞調査"],
            "priority": "重点",
            "sourceId": "test_src",
        },
        {
            "id": "pk_003",
            "name": "森林台帳・GISシステムの整備",
            "categories": ["農業・森林", "GIS・情報システム"],
            "officialListed": True,
            "keywords": ["森林クラウド", "森林GIS"],
            "priority": "通常",
            "sourceId": "test_src",
        },
        {
            "id": "pk_004",
            "name": "航空写真・家屋図作成",
            "categories": ["固定資産・地籍"],
            "officialListed": True,
            "keywords": ["航空写真", "家屋図"],
            "priority": "重点",
            "sourceId": "test_src",
        },
        {
            "id": "pk_005",
            "name": "一般物品（対象外サンプル）",
            "categories": ["その他"],
            "officialListed": False,
            "keywords": ["AED", "自動体外式除細動器"],
            "priority": "対象外",
            "sourceId": "test_src",
        },
    ]
    product_keywords = {
        "schemaVersion": 1,
        "updatedAt": base_date,
        "count": len(pk_items),
        "categories": sorted(VALID_PRODUCT_CATEGORIES),
        "source": {
            "name": "テスト商材台帳",
            "permission": "テスト用",
            "retrievedAt": base_date,
            "rawRows": len(pk_items),
            "uniqueItems": len(pk_items),
        },
        "sources": {
            "test_src": {
                "origin": "テスト台帳",
                "permission": "取得済",
                "retrievedAt": base_date,
            }
        },
        "items": pk_items,
    }

    sources_cfg = {
        "version": 1,
        "updatedAt": base_date,
        "councilSources": [
            {
                "cityId": "kasukabe",
                "name": "春日部市",
                "minutes": "https://www.kasukabe-shigikai.jp/voices/",
                "questionList": "https://www.kasukabe-shigikai.jp/g07_Shitsumon.asp",
            },
            {
                "cityId": "ageo",
                "name": "上尾市",
                "minutes": "https://ssp.kaigiroku.net/tenant/ageo/pg/index.html",
                "questionList": "https://www.city.ageo.lg.jp/site/shigikai/062116012107.html",
            },
        ],
        "layers": {
            "plans": {"cadenceDays": 183, "description": "計画"},
            "budgets": {"cadenceDays": 92, "description": "予算"},
            "bids": {"cadenceDays": 14, "description": "入札"},
            "proposals": {"cadenceDays": 31, "description": "仮説"},
            "council": {"cadenceDays": 7, "description": "議会"},
        },
    }

    known_gaps = [
        {
            "cityId": "ageo",
            "sessionKey": "2026-12",
            "items": 1,
            "state": "pending_publication",
            "reason": "12月定例会の答弁未公表",
            "recheck": "公表後に確認",
        },
        {
            "cityId": "*",
            "sessionKey": "2026-12",
            "items": None,
            "state": "pending_publication",
            "reason": "12月定例会は未公表が多い",
            "recheck": "公表後に確認",
        },
    ]

    (tmp / "data/plans.json").write_text(json.dumps(plans, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    (tmp / "data/budgets.json").write_text(json.dumps(budgets, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    (tmp / "data/bids.json").write_text(json.dumps(bids, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    (tmp / "data/proposals.json").write_text(json.dumps(proposals, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    (tmp / "data/council/kasukabe.json").write_text(
        json.dumps({"cityId": "kasukabe", "name": "春日部市", "updatedAt": base_date, "counts": _council_counts(kasukabe_council), "items": kasukabe_council}, ensure_ascii=False, indent=1) + "\n",
        encoding="utf-8",
    )
    (tmp / "data/council/ageo.json").write_text(
        json.dumps({"cityId": "ageo", "name": "上尾市", "updatedAt": base_date, "counts": _council_counts(ageo_council), "items": ageo_council}, ensure_ascii=False, indent=1) + "\n",
        encoding="utf-8",
    )
    all_council = kasukabe_council + ageo_council
    idx_items = [{k: it.get(k) for k in INDEX_FIELDS} for it in all_council]
    index = {
        "updatedAt": base_date,
        "counts": _council_counts(idx_items, city_ids=city_ids),
        "cities": [{"cityId": c, "name": n} for c, n in cities],
        "items": idx_items,
    }
    (tmp / "data/council/index.json").write_text(json.dumps(index, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    sync_source_snapshots(root=tmp, write=True)
    sync_synthetic_manifest(tmp)

    (tmp / "config/product-keywords.json").write_text(json.dumps(product_keywords, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    (tmp / "config/sources.json").write_text(json.dumps(sources_cfg, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    (tmp / "config/known-gaps.json").write_text(json.dumps(known_gaps, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    ledger = build_ledger(root=tmp)
    (tmp / "state/collection-ledger.json").write_text(json.dumps(ledger, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    review_queue = {
        "schemaVersion": 2,
        "updatedAt": base_date,
        "statuses": ["dismissed", "in_review", "open", "resolved"],
        "priorities": ["high", "low", "medium"],
        "description": "テスト用見直しキュー",
        "summary": {"total": 0, "open": 0, "in_review": 0, "resolved": 0, "dismissed": 0, "orderedRiskOpen": 0},
        "items": [],
    }
    (tmp / "state/proposal-review-queue.json").write_text(json.dumps(review_queue, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    baseline = {
        "schemaVersion": 1,
        "updatedAt": base_date,
        "reason": "synthetic fixture baseline",
        "layers": {
            "plans": len(plans["items"]),
            "budgets": len(budgets["items"]),
            "bids": len(bids["items"]),
            "proposals": len(proposals["items"]),
            "council": len(all_council),
        },
        "council": {
            "total": len(all_council),
            "confirmed": index["counts"]["byStatus"].get("confirmed", 0),
            "byCity": index["counts"]["byCity"],
        },
    }
    (tmp / "state/validation-baseline.json").write_text(json.dumps(baseline, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return tmp


class ConvertTest(unittest.TestCase):
    def test_allowlist_drops_internal_fields(self):
        [out] = convert([sample()])
        self.assertEqual(set(out), set(PUBLIC_FIELDS) - {"closed", "category"})
        self.assertNotIn("inferences", out)
        self.assertNotIn("closed", out)
        self.assertNotIn("category", out)
        self.assertIsNone(out.get("closed"))
        self.assertEqual(out["sessionKey"], "2026-09")
        self.assertEqual(out["progressBucket"], "検討")

        # Non-default category must be preserved
        [custom_cat] = convert([sample(category="emergency-question")])
        self.assertEqual(custom_cat["category"], "emergency-question")

    def test_withdrawn_is_flagged_closed(self):
        [out] = convert([sample(
            status="provisional",
            answerSummary="質問取り下げのため答弁なし。")])
        self.assertEqual(out["closed"], "withdrawn")

    def test_missing_source_url_fails(self):
        with self.assertRaises(ValueError):
            convert([sample(officialUrl="")])

    def test_unmapped_progress_fails(self):
        with self.assertRaises(ValueError):
            convert([sample(progress="謎の進捗")])


class CommittedDataTest(unittest.TestCase):
    """Structural and manifest/baseline consistency checks (no hardcoded snapshot counts)."""

    def test_validate_script_passes(self):
        result = subprocess.run(
            [sys.executable, "scripts/validate_data.py"],
            cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_manifest_and_baseline_consistency(self):
        manifest = json.loads((ROOT / "data/manifest.json").read_text(encoding="utf-8"))
        baseline = json.loads((ROOT / "state/validation-baseline.json").read_text(encoding="utf-8"))
        for name in ("plans", "budgets", "proposals"):
            data = json.loads((ROOT / f"data/{name}.json").read_text(encoding="utf-8"))
            self.assertEqual(len(data["items"]), manifest["layers"][name]["count"], name)
            self.assertGreaterEqual(len(data["items"]), baseline["layers"][name], name)
            self.assertEqual(data["updatedAt"], manifest["layers"][name]["updatedAt"], name)
        bids_idx = load_bids_index_only(ROOT)
        self.assertEqual(len(bids_idx["items"]), manifest["layers"]["bids"]["count"], "bids")
        self.assertGreaterEqual(len(bids_idx["items"]), baseline["layers"]["bids"], "bids")
        self.assertEqual(bids_idx["updatedAt"], manifest["layers"]["bids"]["updatedAt"], "bids")
        index = json.loads((ROOT / "data/council/index.json").read_text(encoding="utf-8"))
        self.assertEqual(len(index["items"]), manifest["layers"]["council"]["count"])
        self.assertGreaterEqual(len(index["items"]), baseline["layers"]["council"])
        self.assertGreaterEqual(
            index["counts"]["byStatus"].get("confirmed", 0),
            baseline["council"]["confirmed"],
        )
        for cid, min_cnt in baseline["council"]["byCity"].items():
            self.assertGreaterEqual(index["counts"]["byCity"].get(cid, 0), min_cnt, cid)

    def test_index_fields_are_allowlisted(self):
        index = json.loads((ROOT / "data/council/index.json").read_text(encoding="utf-8"))
        for item in index["items"]:
            self.assertLessEqual(set(item), set(INDEX_FIELDS))

    def test_ledger_covers_every_cell(self):
        index = json.loads((ROOT / "data/council/index.json").read_text(encoding="utf-8"))
        ledger = json.loads((ROOT / "state/collection-ledger.json").read_text(encoding="utf-8"))
        expected_keys = {
            (c["cityId"], sk)
            for c in index["cities"]
            for sk in index["counts"]["bySessionKey"]
        }
        actual_keys = {(cell["cityId"], cell["sessionKey"]) for cell in ledger["cells"]}
        self.assertEqual(actual_keys, expected_keys)
        self.assertEqual(len(ledger["cells"]), len(expected_keys))
        self.assertEqual(ledger.get("schemaVersion"), 3)
        self.assertEqual(ledger.get("layer"), "all")
        self.assertTrue({"council", "bids", "budgets", "plans", "proposals"}.issubset(ledger.get("layers", {}).keys()))
        required_keys = {"populationCount", "fetchedCount", "nextCheckAt", "attempts", "fetchError"}
        for cell in ledger["cells"]:
            self.assertIn(cell["state"], ledger["states"])
            self.assertTrue(required_keys.issubset(cell.keys()))
            if cell["state"] == "pending_publication":
                self.assertRegex(str(cell["nextCheckAt"] or ""), r"^\d{4}-\d{2}-\d{2}$")

    def test_proposals_evidence_refs_and_invariants(self):
        from bids_loader import build_bid_lookup, get_bid_key, resolve_bid_ref

        by_rkey, by_cno_list = build_bid_lookup(load_bids_merged(ROOT)["items"])
        proposals = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))
        bid_flags = collections.defaultdict(set)
        for prop in proposals["items"]:
            pid = prop["id"]
            refs = prop["evidenceRefs"]
            self.assertEqual(set(refs.keys()), {"bids", "councils", "plans", "budgets"})
            is_ordered = bool(prop.get("isAlreadyOrdered"))
            self.assertEqual(is_ordered, prop.get("aiState") == "ordered_follow", pid)
            for bref in refs["bids"]:
                b = resolve_bid_ref(bref, by_rkey, by_cno_list, city_id=prop["cityId"])
                self.assertIsNotNone(b, f"{pid} references missing bid {bref}")
                self.assertNotIn(b.get("verificationStatus"), BLOCKED_BID_VERIFICATION_STATUSES, bref)
                self.assertFalse(b.get("deletionRecommended"), bref)
                bid_flags[get_bid_key(b)].add(is_ordered)
        for bkey, flags in bid_flags.items():
            self.assertLessEqual(len(flags), 1, f"bid {bkey} linked to both ordered and non-ordered proposals")

    def test_council_files_formatted_and_no_http_urls(self):
        index = json.loads((ROOT / "data/council/index.json").read_text(encoding="utf-8"))
        council_files = sorted((ROOT / "data/council").glob("*.json"))
        self.assertEqual(len(council_files), len(index["cities"]) + 1)
        for path in council_files:
            text = path.read_text(encoding="utf-8")
            self.assertGreaterEqual(text.count("\n"), 10, path.name)
            self.assertNotIn("http://", text, f"http:// link remains in {path.name}")

    def test_ledger_matches_explicit_known_gaps(self):
        known_gaps = json.loads((ROOT / "config/known-gaps.json").read_text(encoding="utf-8"))
        ledger = json.loads((ROOT / "state/collection-ledger.json").read_text(encoding="utf-8"))
        by_key = {(c["cityId"], c["sessionKey"]): c for c in ledger["cells"]}
        for gap in known_gaps:
            cid, sk = gap.get("cityId"), gap.get("sessionKey")
            if cid and cid != "*" and sk:
                self.assertIn((cid, sk), by_key)
                self.assertEqual(by_key[(cid, sk)]["state"], gap["state"])

    def test_proposals_visible_text_excludes_internal_history(self):
        proposals = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))
        manifest = json.loads((ROOT / "data/manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(len(proposals["items"]), manifest["layers"]["proposals"]["count"])
        for prop in proposals["items"]:
            pid = prop["id"]
            self.assertIsInstance(prop.get("summary30"), str)
            self.assertGreaterEqual(len(prop["summary30"].strip()), 20, pid)
            conf = prop.get("confidence")
            self.assertIsInstance(conf, dict, pid)
            self.assertIn(conf.get("level"), ("高", "中", "低"), pid)
            self.assertTrue(str(conf.get("reason") or "").strip(), pid)
            self.assertRegex(str(prop.get("lastVerifiedAt") or ""), r"^\d{4}-\d{2}-\d{2}$", pid)
            visible = "\n".join([
                prop["summary30"],
                conf["reason"],
                (prop.get("whyNow") or {}).get("budgetBid") or "",
                (prop.get("policyBasis") or {}).get("connectionNote") or "",
                " ".join(prop.get("keywords") or []),
            ])
            for token in FORBIDDEN_VISIBLE_TOKENS:
                self.assertNotIn(token, visible, f"{pid} contains {token!r}")

    def test_committed_check_questions_have_stable_unique_ids(self):
        """Enforce stability rules (pattern, uniqueness, non-empty, 2-3 per proposal, metadata) without forcing contiguous indices."""
        proposals = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))["items"]
        manifest = json.loads((ROOT / "data/manifest.json").read_text(encoding="utf-8"))
        pk_items = json.loads((ROOT / "config/product-keywords.json").read_text(encoding="utf-8"))["items"]
        valid_pk_ids = {it["id"] for it in pk_items}
        self.assertEqual(len(proposals), manifest["layers"]["proposals"]["count"])
        seen_ids = set()
        for p in proposals:
            pid = p["id"]
            pattern = re.compile(rf"^{re.escape(pid)}_q\d{{2,}}$")
            qs = p.get("checkQuestions")
            self.assertIsInstance(qs, list, pid)
            self.assertTrue(2 <= len(qs) <= 3, f"{pid} expected 2-3 questions, got {len(qs)}")
            for q in qs:
                self.assertIsInstance(q, dict, pid)
                qid = q.get("id")
                self.assertIsInstance(qid, str, pid)
                self.assertRegex(qid, pattern)
                self.assertNotIn(qid, seen_ids)
                seen_ids.add(qid)
                text = q.get("text")
                self.assertIsInstance(text, str, qid)
                self.assertTrue(text.strip(), qid)
                for tok in FORBIDDEN_VISIBLE_TOKENS:
                    self.assertNotIn(tok, text, qid)
                target_issue = q.get("targetIssue")
                self.assertIsInstance(target_issue, str, qid)
                self.assertTrue(target_issue.strip(), qid)
                follow_up = q.get("followUp")
                self.assertIsInstance(follow_up, str, qid)
                self.assertTrue(follow_up.strip(), qid)
                product_ids = q.get("productIds")
                self.assertIsInstance(product_ids, list, qid)
                self.assertTrue(len(product_ids) >= 1, qid)
                self.assertEqual(len(product_ids), len(set(product_ids)), qid)
                for pk_id in product_ids:
                    self.assertIn(pk_id, valid_pk_ids, f"{qid}: unknown {pk_id}")

    def test_committed_bids_plans_budgets_sources_council_invariants(self):
        bids = load_bids_merged(ROOT)
        manifest = json.loads((ROOT / "data/manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(bids["updatedAt"], manifest["layers"]["bids"]["updatedAt"])
        for b in bids["items"]:
            for utok in FORBIDDEN_BID_URL_TOKENS:
                self.assertNotIn(utok, b["officialUrl"])
            self.assertTrue(b.get("directLinkStatus"))
            self.assertTrue(b.get("sources"))
            self.assertIn(b.get("amountBasis"), VALID_BID_AMOUNT_BASES)

        sources = json.loads((ROOT / "config/sources.json").read_text(encoding="utf-8"))
        for row in sources["councilSources"]:
            self.assertTrue(row.get("minutes"), row["cityId"])
            self.assertTrue(row.get("questionList"), row["cityId"])

        plans = json.loads((ROOT / "data/plans.json").read_text(encoding="utf-8"))["items"]
        for p in plans:
            self.assertNotIn("現職市長", p["mayorPolicy"]["mayorName"], p["cityId"])

        budgets = json.loads((ROOT / "data/budgets.json").read_text(encoding="utf-8"))["items"]
        for b in budgets:
            self.assertNotEqual(b.get("amount"), "UNKNOWN", b["cityId"])

        _, _, merged_by_city = load_merged_council_by_city(ROOT)
        for cid, payload in merged_by_city.items():
            items = payload["items"]
            for it in items:
                if it.get("closed") == "withdrawn":
                    self.assertEqual(it["progress"], "未確認", it["id"])
                    self.assertEqual(it["progressBucket"], "未確認", it["id"])
                self.assertNotEqual(it.get("stance"), "未確認。", it["id"])
                self.assertNotIn("本項目の答弁ではない", it.get("stance") or "", it["id"])
                for pf in it.get("pascoFields") or []:
                    self.assertIn(pf, VALID_PASCO_FIELDS, it["id"])
                blob = json.dumps(
                    {k: it.get(k) for k in ("facts", "unknowns", "answerSummary", "questionSummary", "answererRole", "stance")},
                    ensure_ascii=False,
                )
                for tok in FORBIDDEN_DEBUG_TOKENS:
                    self.assertNotIn(tok, blob, f"{it['id']} contains {tok}")

    def test_committed_review_queue_schema_v2(self):
        q = json.loads((ROOT / "state/proposal-review-queue.json").read_text(encoding="utf-8"))
        self.assertEqual(q.get("schemaVersion"), 2)
        self.assertEqual(q["summary"]["total"], len(q["items"]))

    def test_committed_product_keywords_structure(self):
        pk = json.loads((ROOT / "config/product-keywords.json").read_text(encoding="utf-8"))
        self.assertEqual(pk["schemaVersion"], 1)
        items = pk["items"]
        self.assertEqual(pk["count"], len(items))
        self.assertEqual(pk["source"]["uniqueItems"], len(items))
        self.assertIsInstance(pk.get("sources"), dict)
        self.assertTrue(pk["sources"])
        for it in items:
            self.assertNotIn("source", it, f"inline source must be normalized on {it['id']}")
            self.assertIn(it.get("sourceId"), pk["sources"], f"invalid sourceId on {it['id']}")
        self.assertEqual(set(pk["categories"]), VALID_PRODUCT_CATEGORIES)
        self.assertEqual(len({it["id"] for it in items}), len(items))
        self.assertEqual(len({it["name"] for it in items}), len(items))
        prio_counts = collections.Counter(it["priority"] for it in items)
        for prio in VALID_PRODUCT_PRIORITIES:
            self.assertGreater(prio_counts[prio], 0, f"expected at least one {prio} item")
        bids = load_bids_index_only(ROOT)["items"]
        manifest = json.loads((ROOT / "data/manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(len(bids), manifest["layers"]["bids"]["count"])
        matched = sum(1 for b in bids if match_product_keywords(b["title"], items))
        self.assertGreater(matched, 0)
        self.assertLessEqual(matched, len(bids))

    def test_tier_a_storage_separations_and_omissions(self):
        proposals = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))
        for p in proposals["items"]:
            self.assertNotIn("sourceSnapshot", p, f"inline sourceSnapshot must be separated for {p['id']}")
        snap_path = ROOT / "state/proposal-source-snapshots.json"
        self.assertTrue(snap_path.exists())
        snaps = json.loads(snap_path.read_text(encoding="utf-8"))
        self.assertEqual(snaps.get("schemaVersion"), 1)
        self.assertEqual(set(snaps["snapshots"]), {p["id"] for p in proposals["items"]})

        ledger = json.loads((ROOT / "state/collection-ledger.json").read_text(encoding="utf-8"))
        self.assertNotIn("knownGaps", ledger)

        bids = load_bids_merged(ROOT)
        self.assertNotIn("sourceRunId", bids)
        for b in bids["items"]:
            self.assertNotIn("caseNo", b)
            self.assertIn("directLinkReason", b)

        index = json.loads((ROOT / "data/council/index.json").read_text(encoding="utf-8"))
        for it in index["items"]:
            if "closed" in it:
                self.assertEqual(it["closed"], "withdrawn")
        for c in index["cities"]:
            det = json.loads((ROOT / f"data/council/{c['cityId']}.json").read_text(encoding="utf-8"))
            for it in det["items"]:
                self.assertNotIn("closed", it)
                self.assertNotEqual(it.get("category"), "general-question")

    def test_tier_b_council_delta_format_and_indent1(self):
        index = json.loads((ROOT / "data/council/index.json").read_text(encoding="utf-8"))
        allowed_detail = set(DETAIL_FIELDS)
        detail_count = 0
        for c in index["cities"]:
            det_path = ROOT / f"data/council/{c['cityId']}.json"
            det = json.loads(det_path.read_text(encoding="utf-8"))
            self.assertEqual(det.get("schemaVersion"), COUNCIL_DETAIL_SCHEMA_VERSION, c["cityId"])
            self.assertEqual(det.get("format"), COUNCIL_DETAIL_FORMAT, c["cityId"])
            self.assertEqual(len(det["items"]), det["counts"]["total"], c["cityId"])
            for it in det["items"]:
                self.assertTrue(set(it).issubset(allowed_detail), f"{c['cityId']}/{it.get('id')}: {set(it) - allowed_detail}")
            detail_count += len(det["items"])
        self.assertEqual(detail_count, len(index["items"]))

        _, _, merged_by_city = load_merged_council_by_city(ROOT)
        merged_items = [it for payload in merged_by_city.values() for it in payload["items"]]
        self.assertEqual(len(merged_items), len(index["items"]))
        self.assertEqual(sum(1 for it in merged_items if it.get("closed") == "withdrawn"), 4)
        for it in merged_items:
            self.assertTrue(it.get("officialUrl"), it.get("id"))
            self.assertIn("questionSummary", it, it.get("id"))
            self.assertIn("answerSummary", it, it.get("id"))

        # P-09: generated state JSONs use indent=1
        for rel in ("state/proposal-review-queue.json", "state/validation-baseline.json"):
            raw = (ROOT / rel).read_text(encoding="utf-8")
            parsed = json.loads(raw)
            expected = json.dumps(parsed, ensure_ascii=False, indent=1) + "\n"
            self.assertEqual(raw, expected, f"{rel} must use indent=1")


class SyntheticValidationLogicTest(unittest.TestCase):
    """Fixture-based validation tests covering schema, M-01 holes, F-01 queue, and M-02 product keywords."""

    def _make_repo(self):
        tmp = build_synthetic_repo()
        self.addCleanup(shutil.rmtree, tmp, True)
        return tmp

    def test_synthetic_repo_validates_cleanly(self):
        tmp = self._make_repo()
        errors, warnings, _ = validate(tmp)
        self.assertEqual(errors, [])
        self.assertEqual(warnings, [])

    def test_missing_evidence_ref_targets_fail(self):
        tmp = self._make_repo()
        p = tmp / "data/proposals.json"
        data = json.loads(p.read_text(encoding="utf-8"))
        data["items"][0]["evidenceRefs"]["bids"].append("999999")
        data["items"][0]["evidenceRefs"]["councils"].append("nonexistent_council_id")
        data["items"][0]["evidenceRefs"]["plans"].append("kasukabe:missingPlan")
        data["items"][0]["evidenceRefs"]["budgets"].append("unknown_city")
        p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("missing recordKey/controlNo '999999'", joined)
        self.assertIn("missing id 'nonexistent_council_id'", joined)
        self.assertIn("missing plan key 'kasukabe:missingPlan'", joined)
        self.assertIn("missing city 'unknown_city'", joined)

    def test_flagged_bid_in_evidence_refs_fails(self):
        tmp = self._make_repo()
        bids_p = tmp / "data/bids.json"
        bids = json.loads(bids_p.read_text(encoding="utf-8"))
        bids["items"].append({
            "recordKey": "設計・調査・測量|春日部市|999111",
            "controlNo": "999111",
            "cityId": "kasukabe",
            "category": "設計・調査・測量",
            "openDate": "2026-12-10",
            "title": "未確認テスト案件",
            "office": "道路管理課",
            "winner": "テスト社",
            "amount": 1000,
            "amountBasis": "total",
            "contractStatus": "UNKNOWN",
            "directLinkStatus": "portal_only",
            "verificationStatus": "NOT_FOUND_DELETE_RECOMMENDED",
            "officialUrl": "https://ebidjk2.ebid2.pref.saitama.lg.jp/",
        })
        bids_p.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")
        sync_synthetic_manifest(tmp)

        prop_p = tmp / "data/proposals.json"
        props = json.loads(prop_p.read_text(encoding="utf-8"))
        props["items"][0]["evidenceRefs"]["bids"].append("999111")
        prop_p.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        self.assertTrue(any("flagged/unverified bid '999111'" in e for e in errors), errors)

    def test_invalid_urls_across_layers_fail(self):
        tmp = self._make_repo()
        for rel, mutate in [
            ("data/bids.json", lambda d: d["items"][0].__setitem__("officialUrl", "javascript:alert(1)")),
            ("data/plans.json", lambda d: d["items"][0].__setitem__("officialUrl", "ftp://example.jp/")),
            ("data/budgets.json", lambda d: d["items"][0].__setitem__("officialUrl", "not-a-url")),
            ("data/proposals.json", lambda d: d["items"][0].__setitem__("officialUrl", "https://no-dot-host/path")),
        ]:
            p = tmp / rel
            d = json.loads(p.read_text(encoding="utf-8"))
            mutate(d)
            p.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("bids/", joined)
        self.assertIn("plans/", joined)
        self.assertIn("budgets/", joined)
        self.assertIn("proposals/", joined)

    def test_date_skew_emits_warning_without_failing(self):
        tmp = self._make_repo()
        prop_p = tmp / "data/proposals.json"
        data = json.loads(prop_p.read_text(encoding="utf-8"))
        data["updatedAt"] = "2026-12-01"
        prop_p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        sync_synthetic_manifest(tmp)

        errors, warnings, _ = validate(tmp)
        self.assertEqual(errors, [])
        joined = "\n".join(warnings)
        self.assertIn("proposals.updatedAt (2026-12-01) < bids.updatedAt", joined)
        self.assertIn("900001", joined)

    def test_plan_url_format_and_top_page_substitution_fail(self):
        tmp = self._make_repo()
        plans_p = tmp / "data/plans.json"
        data = json.loads(plans_p.read_text(encoding="utf-8"))
        data["items"][0]["comprehensivePlan"]["url"] = data["items"][0]["officialUrl"]
        data["items"][0]["dxPlan"]["pdfUrl"] = "javascript:void(0)"
        data["items"][0]["dxPlan"]["retrievedAt"] = "bad-date"
        plans_p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("must not substitute city top page", joined)
        self.assertIn("dxPlan.pdfUrl: invalid http/https URL", joined)
        self.assertIn("dxPlan.retrievedAt: invalid or missing ISO date", joined)

    def test_plan_sources_and_pdf_url_and_mayor_policy_checks(self):
        tmp = self._make_repo()
        prop_p = tmp / "data/proposals.json"
        data = json.loads(prop_p.read_text(encoding="utf-8"))
        # kasukabe_road_ordered: bad pdfPage, bad printedPage, >40 quote, dangling ref, missing ref
        data["items"][0]["planSources"] = [
            {"ref": "kasukabe:comprehensivePlan", "pdfPage": 0, "printedPage": "", "quote": "あ" * 41, "note": "bad"},
            {"ref": "kasukabe:nonexistentPlan", "pdfPage": None, "printedPage": None, "quote": None, "note": ""},
        ]
        # kasukabe:mayorPolicy forbids pages
        data["items"][1]["planSources"].append(
            {"ref": "kasukabe:mayorPolicy", "pdfPage": 11, "printedPage": "11", "quote": None, "note": "bad"}
        )
        # ageo:mayorPolicy has pdfUrl=None -> pinned pdfPage fails
        data["items"][2]["planSources"][0]["pdfPage"] = 1
        prop_p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("pdfPage must be null or positive integer", joined)
        self.assertIn("printedPage must be null or non-empty string", joined)
        self.assertIn("quote exceeds 40 chars", joined)
        self.assertIn("not in evidenceRefs.plans", joined)
        self.assertIn("note must be non-empty when pdfPage is null", joined)
        self.assertIn("missing from planSources", joined)
        self.assertIn("mayorPolicy must not specify pdfPage/printedPage", joined)
        self.assertIn("requires valid pdfUrl", joined)

    def test_m01_council_no_break_and_detail_retrieved_at_dead_code_fix(self):
        tmp = self._make_repo()
        # Inject multiple distinct errors across both items in kasukabe.json
        kp = tmp / "data/council/kasukabe.json"
        kdata = json.loads(kp.read_text(encoding="utf-8"))
        kdata["items"][0]["inferences"] = ["leaked"]
        kdata["items"][0]["pascoFields"] = ["不正分野"]
        kdata["items"][0]["sources"][0]["kind"] = "unknown_kind"
        kdata["items"][1]["officialUrl"] = "ftp://bad-url/"
        kdata["items"][1]["progress"] = "記載あり（市の姿勢参照）"
        kdata["items"][1]["progressBucket"] = "記載あり"
        kp.write_text(json.dumps(kdata, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("leaked fields", joined)
        self.assertIn("invalid pascoField", joined)
        self.assertIn("invalid kind", joined)
        self.assertIn("invalid officialUrl", joined)
        self.assertIn("withdrawn item must have progress='未確認'", joined)

        # Verify dead-code fix: detail JSON retrievedAt newer than proposal.lastVerifiedAt triggers warning
        tmp2 = self._make_repo()
        ap = tmp2 / "data/council/ageo.json"
        adata = json.loads(ap.read_text(encoding="utf-8"))
        adata["items"][0]["retrievedAt"] = "2027-01-10T09:00:00+09:00"
        ap.write_text(json.dumps(adata, ensure_ascii=False), encoding="utf-8")

        errors2, warnings2, _ = validate(tmp2)
        self.assertEqual(errors2, [])
        self.assertTrue(
            any("council ageo_20260915_cccccccccc (2027-01-10)" in w for w in warnings2),
            warnings2,
        )

    def test_m01_duplicate_ids_types_enums_sync_ledger_queue_and_configs(self):
        tmp = self._make_repo()

        # 1. Bids: dup controlNo, dup recordKey, negative amount, bad openDate, bad contractStatus
        bp = tmp / "data/bids.json"
        bids = json.loads(bp.read_text(encoding="utf-8"))
        dup_bid = dict(bids["items"][0])
        bids["items"].append(dup_bid)
        bids["items"][1]["amount"] = -100
        bids["items"][1]["openDate"] = "2026/12/12"
        bids["items"][1]["contractStatus"] = "BOGUS"
        bp.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")

        # 2. Proposals: dup id, aiState/isAlreadyOrdered mismatch, forbidden token in whyNow.planDx
        pp = tmp / "data/proposals.json"
        props = json.loads(pp.read_text(encoding="utf-8"))
        props["items"][1]["aiState"] = "ordered_follow"
        props["items"][1]["isAlreadyOrdered"] = False
        props["items"][2]["whyNow"]["planDx"] += " 旧記載あり"
        props["items"].append(dict(props["items"][0]))
        pp.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

        # 3. Council index/detail drift
        ip = tmp / "data/council/index.json"
        idx = json.loads(ip.read_text(encoding="utf-8"))
        idx["items"][0]["theme"] = "indexとdetailで不一致"
        ip.write_text(json.dumps(idx, ensure_ascii=False), encoding="utf-8")

        # 4. Manifest updatedAt mismatch
        mp = tmp / "data/manifest.json"
        man = json.loads(mp.read_text(encoding="utf-8"))
        man["layers"]["plans"]["updatedAt"] = "2026-01-01"
        mp.write_text(json.dumps(man, ensure_ascii=False), encoding="utf-8")

        # 5. Ledger adopted > fetchedCount
        lp = tmp / "state/collection-ledger.json"
        led = json.loads(lp.read_text(encoding="utf-8"))
        led["cells"][0]["fetchedCount"] = 0
        lp.write_text(json.dumps(led, ensure_ascii=False), encoding="utf-8")

        # 6. Review queue summary mismatch
        qp = tmp / "state/proposal-review-queue.json"
        q = json.loads(qp.read_text(encoding="utf-8"))
        q["summary"]["total"] = 99
        qp.write_text(json.dumps(q, ensure_ascii=False), encoding="utf-8")

        # 7. sources.json & known-gaps.json errors
        sp = tmp / "config/sources.json"
        sc = json.loads(sp.read_text(encoding="utf-8"))
        sc["layers"]["bids"]["cadenceDays"] = 0
        sc["councilSources"][0]["minutes"] = "not-url"
        sp.write_text(json.dumps(sc, ensure_ascii=False), encoding="utf-8")

        gp = tmp / "config/known-gaps.json"
        kg = json.loads(gp.read_text(encoding="utf-8"))
        kg[0]["state"] = "bogus_state"
        gp.write_text(json.dumps(kg, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        for expected in (
            "duplicate controlNo",
            "duplicate recordKey",
            "amount must be non-negative number",
            "invalid or missing openDate",
            "invalid contractStatus",
            "isAlreadyOrdered (False) != (aiState == 'ordered_follow')",
            "visible text contains forbidden internal token '旧記載'",
            "duplicate id",
            "council index/detail drift",
            "plans: updatedAt ('2026-12-29') != manifest.layers.plans.updatedAt ('2026-01-01')",
            "adopted (1) > fetchedCount (0)",
            "review_queue.summary.total (99) != actual (0)",
            "sources_config.layers.bids.cadenceDays",
            "sources_config.councilSources[0].minutes: invalid http/https URL",
            "known_gaps[0]: invalid state 'bogus_state'",
        ):
            self.assertIn(expected, joined)

    def test_validate_invalid_summary30_confidence_last_verified_and_check_questions(self):
        tmp = self._make_repo()
        pp = tmp / "data/proposals.json"
        data = json.loads(pp.read_text(encoding="utf-8"))
        data["items"][0]["summary30"] = "短すぎ"
        data["items"][0]["confidence"] = {"level": "最高", "reason": ""}
        data["items"][0]["lastVerifiedAt"] = "2026-13-40"
        data["items"][0]["checkQuestions"][0] = "legacy string"
        data["items"][0]["checkQuestions"][1]["id"] = ""
        data["items"][0]["checkQuestions"][2]["text"] = "   "
        data["items"][1]["checkQuestions"][0]["id"] = data["items"][2]["checkQuestions"][0]["id"]
        data["items"][1]["checkQuestions"][0]["targetIssue"] = "   "
        data["items"][1]["checkQuestions"][0]["followUp"] = ""
        data["items"][1]["checkQuestions"][0]["productIds"] = []
        data["items"][2]["checkQuestions"][0]["productIds"] = ["pk_001", "pk_001", "pk_999"]
        pp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("summary30 must be a string with at least 20 chars", joined)
        self.assertIn("confidence.level must be one of", joined)
        self.assertIn("confidence.reason must be a non-empty string", joined)
        self.assertIn("lastVerifiedAt must be a valid ISO date", joined)
        self.assertIn("must be an object with id and text", joined)
        self.assertIn("invalid or missing id", joined)
        self.assertIn("text must be a non-empty string", joined)
        self.assertIn("duplicate id", joined)
        self.assertIn("targetIssue must be a non-empty string", joined)
        self.assertIn("followUp must be a non-empty string", joined)
        self.assertIn("productIds must be a non-empty list", joined)
        self.assertIn("duplicate productId 'pk_001'", joined)
        self.assertIn("unknown productId 'pk_999'", joined)

    def test_validate_bidirectional_budgets_policy_status_and_embedded_control_nos(self):
        tmp = self._make_repo()
        pp = tmp / "data/proposals.json"
        bp = tmp / "data/budgets.json"
        props = json.loads(pp.read_text(encoding="utf-8"))
        buds = json.loads(bp.read_text(encoding="utf-8"))

        props["items"][0]["evidenceRefs"]["budgets"] = []
        buds["items"][1]["items"][0]["proposalIds"] = []
        props["items"][1]["policyBasis"]["status"] = "UNACQUIRED"
        props["items"][2]["whyNow"]["budgetBid"] += " / 999999 / 900001"

        pp.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")
        bp.write_text(json.dumps(buds, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("evidenceRefs.budgets does not include 'kasukabe'", joined)
        self.assertIn("no budgets/ageo.items[].proposalIds references 'ageo_urban_nurture'", joined)
        self.assertIn("policyBasis.status ('UNACQUIRED') != plans/kasukabe.mayorPolicy.status ('CONFIRMED')", joined)
        self.assertIn("text references nonexistent bid controlNo '999999'", joined)
        self.assertIn("text references bid controlNo '900001' missing from evidenceRefs.bids", joined)

    def test_validate_per_proposal_last_verified_at_warnings_all_4_layers(self):
        tmp = self._make_repo()
        pp = tmp / "data/proposals.json"
        props = json.loads(pp.read_text(encoding="utf-8"))
        props["items"][0]["lastVerifiedAt"] = "2026-12-01"
        pp.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

        errors, warnings, _ = validate(tmp)
        self.assertEqual(errors, [])
        w_line = next((w for w in warnings if "kasukabe_road_ordered" in w and "要再確認" in w), "")
        self.assertTrue(w_line, warnings)
        for marker in ("plan kasukabe:", "budgets", "bid 900001", "council"):
            self.assertIn(marker, w_line)

    def test_ledger_record_attempt_fetch_error_and_clear(self):
        tmp = self._make_repo()
        r1 = subprocess.run(
            [
                sys.executable, str(ROOT / "scripts/build_ledger.py"),
                "--root", str(tmp),
                "--record-attempt",
                "--city", "ageo", "--session", "2026-12",
                "--population", "5", "--fetched", "3",
                "--checked-at", "2027-01-05",
                "--fetch-error", "503 temporary",
                "--error-code", "HTTP_503",
                "--error-url", "https://www.city.ageo.lg.jp/",
            ],
            capture_output=True, text=True,
        )
        self.assertEqual(r1.returncode, 0, r1.stderr)
        after_err = json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        cell = next(c for c in after_err["cells"] if c["cityId"] == "ageo" and c["sessionKey"] == "2026-12")
        self.assertEqual(cell["state"], "fetch_error")
        self.assertEqual(cell["populationCount"], 5)
        self.assertEqual(cell["fetchedCount"], 3)
        self.assertEqual(cell["attempts"], 2)
        self.assertEqual(cell["fetchError"]["code"], "HTTP_503")
        self.assertEqual(cell["nextCheckAt"], "2027-01-12")

        rebuilt = build_ledger(root=tmp)
        cell_rebuilt = next(c for c in rebuilt["cells"] if c["cityId"] == "ageo" and c["sessionKey"] == "2026-12")
        self.assertEqual(cell_rebuilt["state"], "fetch_error")
        self.assertEqual(cell_rebuilt["attempts"], 2)

        r2 = subprocess.run(
            [
                sys.executable, str(ROOT / "scripts/build_ledger.py"),
                "--root", str(tmp),
                "--record-attempt",
                "--city", "ageo", "--session", "2026-12",
                "--checked-at", "2027-01-12",
                "--clear-error",
            ],
            capture_output=True, text=True,
        )
        self.assertEqual(r2.returncode, 0, r2.stderr)
        after_clear = json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        cell_clear = next(c for c in after_clear["cells"] if c["cityId"] == "ageo" and c["sessionKey"] == "2026-12")
        self.assertEqual(cell_clear["state"], "pending_publication")
        self.assertIsNone(cell_clear["fetchError"])
        self.assertEqual(cell_clear["attempts"], 3)

    def test_baseline_regression_detection_and_manifest_baseline(self):
        tmp = self._make_repo()
        errors, _, _ = validate(tmp)
        self.assertEqual(errors, [])

        errors_m, _, _ = validate(tmp, baseline_path=tmp / "data/manifest.json")
        self.assertEqual(errors_m, [])

        bl_path = tmp / "state/validation-baseline.json"
        bl = json.loads(bl_path.read_text(encoding="utf-8"))
        bl["layers"]["bids"] += 1
        bl["layers"]["council"] += 2
        bl["council"]["confirmed"] += 1
        bl["council"]["byCity"]["ageo"] += 1
        bl_path.write_text(json.dumps(bl, ensure_ascii=False), encoding="utf-8")

        errors_reg, _, _ = validate(tmp)
        joined = "\n".join(errors_reg)
        self.assertIn("layers.bids decreased", joined)
        self.assertIn("layers.council decreased", joined)
        self.assertIn("council.confirmed decreased", joined)
        self.assertIn("council.byCity.ageo decreased", joined)

    def test_diff_report_markdown_counts_transitions_add_remove_and_alerts(self):
        before_dir = self._make_repo()
        after_dir = self._make_repo()

        pp = after_dir / "data/proposals.json"
        props = json.loads(pp.read_text(encoding="utf-8"))
        props["items"][0]["confidence"]["level"] = "低"
        props["items"][0]["aiState"] = "urgent"
        removed_id = props["items"].pop()["id"]
        props["items"].append({
            "id": "kasukabe_new_test",
            "cityId": "kasukabe",
            "aiState": "nurture",
            "title": "テスト新規仮説",
            "confidence": {"level": "低", "reason": "テスト"},
        })
        pp.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

        ip = after_dir / "data/council/index.json"
        idx = json.loads(ip.read_text(encoding="utf-8"))
        next(it for it in idx["items"] if it["status"] == "confirmed")["status"] = "provisional"
        ip.write_text(json.dumps(idx, ensure_ascii=False), encoding="utf-8")

        diff = compute_diff(load_snapshot_from_dir(before_dir), load_snapshot_from_dir(after_dir))
        md = render_markdown(diff, "before", "after", generated_at="2026-12-29 12:00:00")
        self.assertIn("減少・削除アラート", md)
        self.assertIn("`council.confirmed` 件数が減少しています", md)
        self.assertIn("`proposals` に削除項目があります", md)
        self.assertIn("kasukabe_new_test", md)
        self.assertIn(removed_id, md)
        self.assertIn("confidence.level", md)
        self.assertIn("aiState", md)
        self.assertIn("confirmed -> provisional", md)

    def test_f01_queue_versioned_id_reopen_rollforward_and_legacy_migration(self):
        base_dir = self._make_repo()
        v1_dir = self._make_repo()
        v2_dir = self._make_repo()

        # First update to kasukabe budget
        b1_p = v1_dir / "data/budgets.json"
        b1 = json.loads(b1_p.read_text(encoding="utf-8"))
        b1["items"][0]["note"] = "6月補正反映"
        b1_p.write_text(json.dumps(b1, ensure_ascii=False), encoding="utf-8")

        # Second update to the same kasukabe budget
        b2_p = v2_dir / "data/budgets.json"
        b2 = json.loads(b2_p.read_text(encoding="utf-8"))
        b2["items"][0]["note"] = "9月補正反映"
        b2_p.write_text(json.dumps(b2, ensure_ascii=False), encoding="utf-8")

        r1 = analyze_impact(load_impact_snapshot(base_dir), load_impact_snapshot(v1_dir), today="2027-06-01")
        bud_entry_1 = next(d for d in r1["directImpacts"] if d["sourceLayer"] == "budgets" and d["sourceId"] == "kasukabe")
        self.assertRegex(bud_entry_1["sourceHash"], r"^[0-9a-f]{8}$")
        self.assertTrue(bud_entry_1["queueId"].endswith(f":{bud_entry_1['sourceHash']}"))

        q1 = merge_review_queue(None, r1, "base", "v1", "2027-06-01")
        self.assertEqual(q1["schemaVersion"], 2)
        first_qid = next(it["queueId"] for it in q1["items"] if it["sourceId"] == "kasukabe" and it["proposalId"] == "kasukabe_hazard_urgent")

        # Re-merging identical report after resolving must stay idempotent
        for it in q1["items"]:
            if it["queueId"] == first_qid:
                it["status"] = "resolved"
                it["resolvedAt"] = "2027-06-05"
        q1_remerged = merge_review_queue(q1, r1, "base", "v1", "2027-06-06")
        self.assertEqual(len(q1_remerged["items"]), len(q1["items"]))
        self.assertEqual(next(it for it in q1_remerged["items"] if it["queueId"] == first_qid)["status"], "resolved")

        # Second update (different sourceHash):
        #  - kasukabe_hazard_urgent (resolved) MUST reopen as a new open item while keeping resolved history
        #  - kasukabe_road_ordered (still open) MUST roll forward in-place to the new hash
        r2 = analyze_impact(load_impact_snapshot(base_dir), load_impact_snapshot(v2_dir), today="2027-09-01")
        q2 = merge_review_queue(q1_remerged, r2, "v1", "v2", "2027-09-01")
        haz_items = [it for it in q2["items"] if it["proposalId"] == "kasukabe_hazard_urgent" and it["sourceId"] == "kasukabe"]
        self.assertEqual(len(haz_items), 2)
        self.assertEqual({it["status"] for it in haz_items}, {"resolved", "open"})
        road_items = [it for it in q2["items"] if it["proposalId"] == "kasukabe_road_ordered" and it["sourceId"] == "kasukabe"]
        self.assertEqual(len(road_items), 1)
        self.assertEqual(road_items[0]["status"], "open")
        self.assertNotEqual(road_items[0]["sourceHash"], bud_entry_1["sourceHash"])

        # Write q2 into v2_dir and validate()
        (v2_dir / "state/proposal-review-queue.json").write_text(
            json.dumps(q2, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        errors_q2, _, _ = validate(v2_dir)
        self.assertEqual(errors_q2, [])

        # Legacy v1 queue migration idempotency + reopen on source change
        legacy_q = {
            "schemaVersion": 1,
            "updatedAt": "2026-12-20",
            "items": [
                {
                    "queueId": "direct:kasukabe_hazard_urgent:budgets:kasukabe:budget_changed",
                    "status": "resolved",
                    "priority": "high",
                    "kind": "direct",
                    "proposalId": "kasukabe_hazard_urgent",
                    "cityId": "kasukabe",
                    "sourceLayer": "budgets",
                    "sourceId": "kasukabe",
                    "trigger": "budget_changed",
                    "orderedRisk": False,
                    "reason": "old",
                    "checkFields": ["evidenceRefs.budgets"],
                    "sourceDiff": "old -> prev",
                    "detectedAt": "2026-12-20",
                    "lastSeenAt": "2026-12-20",
                    "resolvedAt": "2026-12-21",
                    "resolutionNote": "確認済",
                }
            ],
        }
        migrated = migrate_review_queue(legacy_q)
        migrated_twice = migrate_review_queue(migrated)
        self.assertEqual(migrated, migrated_twice)
        self.assertEqual(migrated["schemaVersion"], 2)
        self.assertRegex(migrated["items"][0]["sourceHash"], r"^[0-9a-f]{8}$")
        self.assertTrue(migrated["items"][0]["queueId"].endswith(f":{migrated['items'][0]['sourceHash']}"))
        self.assertEqual(migrated["items"][0]["migratedFromQueueId"], legacy_q["items"][0]["queueId"])

        q_from_legacy = merge_review_queue(legacy_q, r2, "v1", "v2", "2027-09-01")
        haz_from_legacy = [it for it in q_from_legacy["items"] if it["proposalId"] == "kasukabe_hazard_urgent"]
        self.assertEqual({it["status"] for it in haz_from_legacy}, {"resolved", "open"})

        # Abolished proposal referenced by resolved history is allowed; open is rejected
        tmp_ab = self._make_repo()
        ab_queue = {
            "schemaVersion": 2,
            "updatedAt": "2026-12-29",
            "statuses": ["dismissed", "in_review", "open", "resolved"],
            "priorities": ["high", "low", "medium"],
            "summary": {"total": 1, "open": 0, "in_review": 0, "resolved": 1, "dismissed": 0, "orderedRiskOpen": 0},
            "items": [
                {
                    "queueId": "direct:old_abolished:budgets:kasukabe:budget_changed:deadbeef",
                    "sourceHash": "deadbeef",
                    "status": "resolved",
                    "priority": "low",
                    "kind": "direct",
                    "proposalId": "old_abolished",
                    "cityId": "kasukabe",
                    "sourceLayer": "budgets",
                    "sourceId": "kasukabe",
                    "trigger": "budget_changed",
                    "orderedRisk": False,
                    "reason": "old",
                    "checkFields": ["summary30"],
                }
            ],
        }
        pp = tmp_ab / "data/proposals.json"
        pdata = json.loads(pp.read_text(encoding="utf-8"))
        pdata["exceptions"].append({
            "id": "old_abolished",
            "title": "廃止済み仮説",
            "abolishedAt": "2026-12-28",
            "reason": "計画終了",
        })
        pp.write_text(json.dumps(pdata, ensure_ascii=False), encoding="utf-8")
        qp = tmp_ab / "state/proposal-review-queue.json"
        qp.write_text(json.dumps(ab_queue, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(validate(tmp_ab)[0], [])

        ab_queue["items"][0]["status"] = "open"
        ab_queue["summary"] = {"total": 1, "open": 1, "in_review": 0, "resolved": 0, "dismissed": 0, "orderedRiskOpen": 0}
        qp.write_text(json.dumps(ab_queue, ensure_ascii=False), encoding="utf-8")
        errs_open, _, _ = validate(tmp_ab)
        self.assertTrue(any("abolished" in e for e in errs_open), errs_open)

    def test_m02_product_keywords_connected_to_analyze_impact(self):
        before_dir = self._make_repo()
        after_dir = self._make_repo()

        # 1. Add unlinked new bid matching a 重点 product keyword (路面下空洞調査) -> product_keyword_match, orderedRisk=True
        # 2. Add new bid matching 対象外 product keyword (AED) -> MUST NOT enter queue
        # 3. Add new bid matching an existing proposal indirectly via product keyword (道路図 -> pk_001 -> kasukabe_road_ordered)
        bp = after_dir / "data/bids.json"
        bids = json.loads(bp.read_text(encoding="utf-8"))
        bids["items"].extend([
            {
                "recordKey": "設計・調査・測量|春日部市|900101",
                "controlNo": "900101",
                "cityId": "kasukabe",
                "category": "設計・調査・測量",
                "openDate": "2026-12-29",
                "title": "市道路面下空洞調査業務委託",
                "office": "維持課",
                "winner": "テスト航測株式会社",
                "amount": 5000000,
                "amountBasis": "total",
                "contractStatus": "UNKNOWN",
                "directLinkStatus": "portal_only",
                "verificationStatus": "VERIFIED",
                "officialUrl": "https://ebidjk2.ebid2.pref.saitama.lg.jp/",
            },
            {
                "recordKey": "物品|春日部市|900102",
                "controlNo": "900102",
                "cityId": "kasukabe",
                "category": "物品",
                "openDate": "2026-12-29",
                "title": "自動体外式除細動器（AED）賃貸借",
                "office": "総務課",
                "winner": "テスト機器株式会社",
                "amount": 200000,
                "amountBasis": "monthly",
                "contractStatus": "UNKNOWN",
                "directLinkStatus": "portal_only",
                "verificationStatus": "VERIFIED",
                "officialUrl": "https://ebidjk2.ebid2.pref.saitama.lg.jp/",
            },
        ])
        bp.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")

        # 4. Add confirmed council item matching 通常 product keyword (森林クラウド) -> product_keyword_match, orderedRisk=False
        # 5. Add confirmed council item matching 対象外 (AED) -> MUST NOT enter queue
        kp = after_dir / "data/council/kasukabe.json"
        kdata = json.loads(kp.read_text(encoding="utf-8"))
        kdata["items"].extend([
            {
                "id": "kasukabe_20261220_eeeeeeeeee",
                "cityId": "kasukabe",
                "meetingDate": "2026-12-20",
                "session": "令和8年12月定例会",
                "sessionKey": "2026-12",
                "category": "general-question",
                "theme": "森林クラウド導入について",
                "questionSummary": "森林クラウド活用予定を質問。",
                "answerSummary": "次期導入を検討する。",
                "answererRole": "環境部長",
                "stance": "検討",
                "progress": "検討中",
                "progressBucket": "検討",
                "pascoFields": ["環境保全"],
                "facts": [],
                "unknowns": [],
                "closed": None,
                "officialUrl": "https://www.kasukabe-shigikai.jp/voices/20261220",
                "sources": [{"kind": "minutes", "specificity": "direct", "url": "https://www.kasukabe-shigikai.jp/voices/20261220", "label": "会議録"}],
                "sourceTitle": "会議録",
                "retrievedAt": "2026-12-29T10:00:00+09:00",
                "status": "confirmed",
            },
            {
                "id": "kasukabe_20261220_ffffffffff",
                "cityId": "kasukabe",
                "meetingDate": "2026-12-20",
                "session": "令和8年12月定例会",
                "sessionKey": "2026-12",
                "category": "general-question",
                "theme": "AED設置増設について",
                "questionSummary": "自動体外式除細動器（AED）の増設を質問。",
                "answerSummary": "増設を進める。",
                "answererRole": "総務部長",
                "stance": "推進",
                "progress": "推進",
                "progressBucket": "推進・進行",
                "pascoFields": ["防災・減災"],
                "facts": [],
                "unknowns": [],
                "closed": None,
                "officialUrl": "https://www.kasukabe-shigikai.jp/voices/20261220b",
                "sources": [{"kind": "minutes", "specificity": "direct", "url": "https://www.kasukabe-shigikai.jp/voices/20261220b", "label": "会議録"}],
                "sourceTitle": "会議録",
                "retrievedAt": "2026-12-29T10:00:00+09:00",
                "status": "confirmed",
            },
        ])
        kp.write_text(json.dumps(kdata, ensure_ascii=False), encoding="utf-8")
        sync_synthetic_manifest(after_dir)

        report = analyze_impact(load_impact_snapshot(before_dir), load_impact_snapshot(after_dir), today="2026-12-29")
        cands = report["candidateImpacts"]

        bid_pk = next((c for c in cands if c["sourceId"] == "設計・調査・測量|春日部市|900101"), None)
        self.assertIsNotNone(bid_pk, cands)
        self.assertEqual(bid_pk["kind"], "product_keyword_match")
        self.assertIsNone(bid_pk["proposalId"])
        self.assertFalse(bid_pk["orderedRisk"])
        self.assertEqual(bid_pk["priority"], "high")
        self.assertTrue(bid_pk["queueId"].startswith("pk:kasukabe:bids:設計・調査・測量|春日部市|900101:bid_new:"))
        self.assertTrue(any(m["id"] == "pk_002" for m in bid_pk["productMatches"]))

        cou_pk = next((c for c in cands if c["sourceId"] == "kasukabe_20261220_eeeeeeeeee"), None)
        self.assertIsNotNone(cou_pk, cands)
        self.assertEqual(cou_pk["kind"], "product_keyword_match")
        self.assertFalse(cou_pk["orderedRisk"])
        self.assertEqual(cou_pk["priority"], "medium")
        self.assertTrue(any(m["id"] == "pk_003" for m in cou_pk["productMatches"]))

        # Excluded (対象外) items must NOT be queued
        self.assertFalse(any(c["sourceId"] == "900102" for c in cands))
        self.assertFalse(any(c["sourceId"] == "kasukabe_20261220_ffffffffff" for c in cands))

        # Queue validates cleanly after merging product_keyword_match items
        merged_q = merge_review_queue(None, report, "before", "after", "2026-12-29")
        (after_dir / "state/proposal-review-queue.json").write_text(
            json.dumps(merged_q, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        led = build_ledger(root=after_dir)
        for cell in led["cells"]:
            if cell["fetchedCount"] < cell["adopted"]:
                cell["fetchedCount"] = cell["adopted"]
        (after_dir / "state/collection-ledger.json").write_text(
            json.dumps(led, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
        )
        errors, _, _ = validate(after_dir)
        self.assertEqual(errors, [])

    def test_m02_indirect_product_keyword_links_to_existing_proposal(self):
        before_dir = self._make_repo()
        after_dir = self._make_repo()
        # Add bid containing "道路図" (synonym in pk_001, not directly in proposal's keywords)
        bp = after_dir / "data/bids.json"
        bids = json.loads(bp.read_text(encoding="utf-8"))
        bids["items"].append({
            "recordKey": "設計・調査・測量|春日部市|900201",
            "controlNo": "900201",
            "cityId": "kasukabe",
            "category": "設計・調査・測量",
            "openDate": "2026-12-29",
            "title": "春日部市管内道路図修正業務",
            "office": "維持課",
            "winner": "テスト測量株式会社",
            "amount": 3000000,
            "amountBasis": "total",
            "contractStatus": "UNKNOWN",
            "directLinkStatus": "portal_only",
            "verificationStatus": "VERIFIED",
            "officialUrl": "https://ebidjk2.ebid2.pref.saitama.lg.jp/",
        })
        bp.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")

        report = analyze_impact(load_impact_snapshot(before_dir), load_impact_snapshot(after_dir), today="2026-12-29")
        hit = next(
            (c for c in report["candidateImpacts"] if c["sourceId"] == "設計・調査・測量|春日部市|900201" and c["proposalId"] == "kasukabe_road_ordered"),
            None,
        )
        self.assertIsNotNone(hit, report["candidateImpacts"])
        self.assertTrue(any(m["id"] == "pk_001" for m in hit["productMatches"]))

    def test_validate_rejects_product_keywords_schema_errors(self):
        tmp = self._make_repo()
        pk_p = tmp / "config/product-keywords.json"
        data = json.loads(pk_p.read_text(encoding="utf-8"))
        data["count"] = 999
        data["items"][1]["id"] = data["items"][0]["id"]
        data["items"][2]["name"] = data["items"][0]["name"]
        data["items"][3]["keywords"] = []
        data["items"][4]["keywords"].extend(["測量", "GIS", data["items"][4]["keywords"][0]])
        data["items"][0]["priority"] = "最優先"
        data["items"][0]["officialUrl"] = "http://www.pasco.co.jp/insecure"
        data["items"][1]["officialListed"] = "有"
        data["items"][1]["officialUrl"] = "not-a-url"
        data["items"][1]["officialUrlCheckedAt"] = "2026-99-99"
        data["items"][2]["categories"] = ["未知分類", "参考"]
        data["items"][2]["officialUrl"] = "https://www.pasco.co.jp/valid/"
        data["items"][2]["officialUrlCheckedAt"] = "2026-12-30"
        data["items"][3]["sourceId"] = "unknown_src"
        data["items"][3]["officialUrl"] = None
        data["items"][3]["officialUrlCheckedAt"] = None
        data["items"][4]["source"] = {"origin": "x", "permission": "y", "retrievedAt": "2026-12-29"}
        data["sources"]["test_src"]["retrievedAt"] = "2026-99-99"
        data["sources"]["test_src"]["permission"] = ""
        pk_p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        for expected in (
            "product_keywords: count (999) != actual (5)",
            "duplicate id",
            "duplicate name",
            "keywords must be a non-empty list",
            "overly generic keyword forbidden '測量'",
            "overly generic keyword forbidden 'GIS'",
            "duplicate keyword",
            "priority must be one of",
            "officialUrl must be null or a valid https URL, got 'http://www.pasco.co.jp/insecure'",
            "officialUrl must be null or a valid https URL, got 'not-a-url'",
            "officialUrlCheckedAt must be null or a valid ISO date, got '2026-99-99'",
            "officialListed must be boolean",
            "invalid category '未知分類'",
            "invalid category '参考'",
            "sourceId 'unknown_src' not found",
            "redundant inline source is forbidden",
            "sources['test_src'].retrievedAt must be a valid ISO date",
            "sources['test_src'].permission must be a non-empty string",
        ):
            self.assertIn(expected, joined)

    def test_keyword_matching_normalization_and_priority_filter(self):
        tmp = self._make_repo()
        items = json.loads((tmp / "config/product-keywords.json").read_text(encoding="utf-8"))["items"]

        m_forest = match_product_keywords("森林クラウド（森林ＧＩＳ）システム更新業務委託", items)
        self.assertTrue(any(m["name"] == "森林台帳・GISシステムの整備" for m in m_forest), m_forest)

        m_multi = match_product_keywords("令和８年度航空写真作成及び家屋図更新業務委託", items)
        self.assertTrue(any(m["name"] == "航空写真・家屋図作成" for m in m_multi), m_multi)

        self.assertEqual(match_product_keywords("自動体外式除細動器（AED）賃貸借", items), [])
        m_incl = match_product_keywords("自動体外式除細動器（AED）賃貸借", items, include_excluded=True)
        self.assertTrue(any(m["id"] == "pk_005" for m in m_incl))

    def test_f03_data_growth_keeps_validation_passing(self):
        """Adding 1 bid, 1 proposal, 1 product keyword, and 1 new council session must stay green."""
        tmp = self._make_repo()

        bp = tmp / "data/bids.json"
        bids = json.loads(bp.read_text(encoding="utf-8"))
        bids["items"].append({
            "recordKey": "設計・調査・測量|春日部市|900999",
            "controlNo": "900999",
            "cityId": "kasukabe",
            "category": "設計・調査・測量",
            "openDate": "2027-01-10",
            "title": "新規追加テスト業務",
            "office": "テスト課",
            "winner": "テスト社",
            "amount": 1000000,
            "amountBasis": "total",
            "contractStatus": "UNKNOWN",
            "directLinkStatus": "portal_only",
            "verificationStatus": "VERIFIED",
            "officialUrl": "https://ebidjk2.ebid2.pref.saitama.lg.jp/",
        })
        bp.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")

        pp = tmp / "data/proposals.json"
        props = json.loads(pp.read_text(encoding="utf-8"))
        props["items"].append({
            "id": "kasukabe_extra_nurture",
            "cityId": "kasukabe",
            "aiState": "nurture",
            "isAlreadyOrdered": False,
            "title": "春日部市 追加テスト仮説",
            "summary30": "定期更新で新規仮説が1件増えても検証と構造テストが壊れないことを確認する。",
            "confidence": {"level": "低", "reason": "テスト追加仮説。"},
            "lastVerifiedAt": "2026-12-29",
            "officialUrl": "https://www.city.kasukabe.lg.jp/plan/comp.pdf",
            "policyBasis": {"status": "CONFIRMED", "policySummary": "テスト", "connectionNote": "テスト"},
            "whyNow": {"planDx": "テスト", "budgetBid": "テスト"},
            "checkQuestions": [{
                "id": "kasukabe_extra_nurture_q05",
                "text": "欠番連番IDを許容できるか？",
                "targetIssue": "テスト用課題",
                "productIds": ["pk_001"],
                "followUp": "「あり」と言われたら → 詳細確認。／「なし」と言われたら → 時期確認。",
            }],
            "unknowns": ["時期未確認"],
            "evidenceRefs": {"bids": [], "councils": [], "plans": [], "budgets": []},
            "planSources": [],
        })
        pp.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

        pkp = tmp / "config/product-keywords.json"
        pk = json.loads(pkp.read_text(encoding="utf-8"))
        pk["items"].append({
            "id": "pk_006",
            "name": "追加テスト商材",
            "categories": ["その他"],
            "officialListed": False,
            "keywords": ["テスト商材KW"],
            "priority": "通常",
            "sourceId": "test_src",
        })
        pk["count"] = len(pk["items"])
        pk["source"]["uniqueItems"] = len(pk["items"])
        pkp.write_text(json.dumps(pk, ensure_ascii=False), encoding="utf-8")

        kp = tmp / "data/council/kasukabe.json"
        kdata = json.loads(kp.read_text(encoding="utf-8"))
        kdata["items"].append({
            "id": "kasukabe_20270310_1234567890",
            "cityId": "kasukabe",
            "meetingDate": "2027-03-10",
            "session": "令和9年3月定例会",
            "sessionKey": "2027-03",
            "theme": "新会期テスト質問",
            "questionSummary": "新会期テスト",
            "answerSummary": "答弁テスト",
            "answererRole": "部長",
            "stance": "検討",
            "progress": "検討中",
            "progressBucket": "検討",
            "pascoFields": ["DX・分析"],
            "facts": [],
            "unknowns": [],
            "officialUrl": "https://www.kasukabe-shigikai.jp/voices/20270310",
            "sources": [{"kind": "minutes", "specificity": "direct", "url": "https://www.kasukabe-shigikai.jp/voices/20270310", "label": "会議録"}],
            "sourceTitle": "会議録",
            "retrievedAt": "2027-03-15T10:00:00+09:00",
            "status": "confirmed",
        })
        kp.write_text(json.dumps(kdata, ensure_ascii=False), encoding="utf-8")

        sync_source_snapshots(root=tmp, write=True)
        sync_synthetic_manifest(tmp)
        led = build_ledger(root=tmp)
        (tmp / "state/collection-ledger.json").write_text(json.dumps(led, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        errors, _, summary = validate(tmp)
        self.assertEqual(errors, [])
        self.assertEqual(summary["layers"]["bids"], 4)
        self.assertEqual(summary["layers"]["proposals"], 4)
        self.assertEqual(summary["product_keywords_total"], 6)
        self.assertIn("2027-03", summary["by_session"])


class Phase2AutomationSafetyTest(unittest.TestCase):
    """Tests for Phase 2 fixes: F-05 (ledger), F-02 (council SSOT/patch), M-04 (atomic/manifest/PWA)."""

    def setUp(self):
        self._tmpdirs = []

    def tearDown(self):
        for td in self._tmpdirs:
            shutil.rmtree(td, ignore_errors=True)

    def _make_repo(self):
        tmp = build_synthetic_repo()
        self._tmpdirs.append(tmp)
        return tmp

    def _write_sw_fixture(self, root, sw_version="v3-1", extra_shell=""):
        for rel in ("index.html", "assets/app.css", "assets/app.js", "manifest.webmanifest", "assets/icon.svg"):
            p = root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"/* fixture {rel} */\n{extra_shell}", encoding="utf-8")
        sw = f'''const VERSION = "{sw_version}";
const SHELL = [
  "./",
  "./index.html",
  "./assets/app.css",
  "./assets/app.js",
  "./manifest.webmanifest",
  "./assets/icon.svg",
];
const DATA = [
  "./data/manifest.json",
  "./data/plans.json",
  "./data/budgets.json",
  "./data/bids.json",
  "./data/proposals.json",
  "./data/council/index.json",
  "./config/product-keywords.json",
];
'''
        (root / "sw.js").write_text(sw, encoding="utf-8")

    # ---- F-05 tests ----
    def test_f05_pre_generate_new_session_and_record_attempt_without_crash(self):
        tmp = self._make_repo()
        # config/sessions.json pre-generates 2027-03 as not_attempted
        (tmp / "config/sessions.json").write_text(
            json.dumps({
                "schemaVersion": 1,
                "updatedAt": "2026-12-29",
                "sessions": ["2026-09", "2026-12", "2027-03"],
            }, ensure_ascii=False, indent=1) + "\n",
            encoding="utf-8",
        )
        r0 = subprocess.run(
            [sys.executable, str(ROOT / "scripts/build_ledger.py"), "--root", str(tmp)],
            capture_output=True, text=True,
        )
        self.assertEqual(r0.returncode, 0, r0.stderr)
        led = json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        new_cells = [c for c in led["cells"] if c["sessionKey"] == "2027-03"]
        self.assertEqual(len(new_cells), 2)
        for c in new_cells:
            self.assertEqual(c["state"], "not_attempted")
            self.assertEqual(c["adopted"], 0)
            self.assertEqual(c["fetchedCount"], 0)
            self.assertTrue(c["nextCheckAt"])

        # Direct --record-attempt on an unseen session (2027-06) with fetch_error works
        r1 = subprocess.run(
            [
                sys.executable, str(ROOT / "scripts/build_ledger.py"),
                "--root", str(tmp),
                "--record-attempt",
                "--city", "ageo", "--session", "2027-06",
                "--checked-at", "2027-06-01",
                "--fetch-error", "503 temporary",
                "--error-code", "HTTP_503",
                "--error-url", "https://www.city.ageo.lg.jp/",
            ],
            capture_output=True, text=True,
        )
        self.assertEqual(r1.returncode, 0, r1.stderr)
        led2 = json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        target = next(c for c in led2["cells"] if c["cityId"] == "ageo" and c["sessionKey"] == "2027-06")
        self.assertEqual(target["state"], "fetch_error")
        self.assertEqual(target["attempts"], 1)
        errors, _, _ = validate(tmp)
        self.assertEqual(errors, [])

        # Invalid sessionKey must fail
        r_bad = subprocess.run(
            [sys.executable, str(ROOT / "scripts/build_ledger.py"), "--root", str(tmp), "--add-session", "2027-13"],
            capture_output=True, text=True,
        )
        self.assertNotEqual(r_bad.returncode, 0)

    def test_f05_no_false_complete_on_unverified_pop_gap_or_fetch_error(self):
        tmp = self._make_repo()
        # 1. Without populationCount, all-confirmed cell must be complete_unverified_population
        led = build_ledger(root=tmp)
        cell_k = next(c for c in led["cells"] if c["cityId"] == "kasukabe" and c["sessionKey"] == "2026-09")
        self.assertEqual(cell_k["state"], "complete_unverified_population")
        self.assertIsNone(cell_k["populationCount"])

        # 2. With population=2 > fetched=1 (and confirmed), state must be partial
        led2 = build_ledger(root=tmp, attempt_update={
            "cityId": "kasukabe", "sessionKey": "2026-09",
            "population": 2, "fetched": 1, "checkedAt": "2027-01-05",
        })
        (tmp / "state/collection-ledger.json").write_text(json.dumps(led2, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        c2 = next(c for c in led2["cells"] if c["cityId"] == "kasukabe" and c["sessionKey"] == "2026-09")
        self.assertEqual(c2["state"], "partial")
        self.assertTrue(c2["nextCheckAt"])

        # 3. With fetchError on an all-confirmed cell, state must be fetch_error and error preserved
        led3 = build_ledger(root=tmp, attempt_update={
            "cityId": "kasukabe", "sessionKey": "2026-09",
            "population": 1, "fetched": 1, "checkedAt": "2027-01-06",
            "fetchError": "timeout", "errorCode": "TIMEOUT",
        })
        (tmp / "state/collection-ledger.json").write_text(json.dumps(led3, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        c3 = next(c for c in led3["cells"] if c["cityId"] == "kasukabe" and c["sessionKey"] == "2026-09")
        self.assertEqual(c3["state"], "fetch_error")
        self.assertIsNotNone(c3["fetchError"])

        # Rebuilding without --clear-error preserves fetch_error
        led3b = build_ledger(root=tmp)
        c3b = next(c for c in led3b["cells"] if c["cityId"] == "kasukabe" and c["sessionKey"] == "2026-09")
        self.assertEqual(c3b["state"], "fetch_error")
        self.assertIsNotNone(c3b["fetchError"])

        # 4. Clearing error with population == fetched transitions to complete
        led4 = build_ledger(root=tmp, attempt_update={
            "cityId": "kasukabe", "sessionKey": "2026-09",
            "population": 1, "fetched": 1, "checkedAt": "2027-01-07",
            "clearError": True,
        })
        (tmp / "state/collection-ledger.json").write_text(json.dumps(led4, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        c4 = next(c for c in led4["cells"] if c["cityId"] == "kasukabe" and c["sessionKey"] == "2026-09")
        self.assertEqual(c4["state"], "complete")
        self.assertIsNone(c4["fetchError"])
        self.assertIsNone(c4["nextCheckAt"])
        errors, _, _ = validate(tmp)
        self.assertEqual(errors, [])

        # 5. validate_data rejects forged state='complete' with null population
        bad_led = json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        for c in bad_led["cells"]:
            if c["cityId"] == "kasukabe" and c["sessionKey"] == "2026-09":
                c["populationCount"] = None
                c["state"] = "complete"
        (tmp / "state/collection-ledger.json").write_text(json.dumps(bad_led, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        v_errs, _, _ = validate(tmp)
        self.assertTrue(any("requires verified populationCount" in e for e in v_errs), v_errs)

    def test_f05_fetched_count_follows_growth_and_rejects_under_adopted(self):
        tmp = self._make_repo()
        # Add a new council item to kasukabe/2026-09 without touching ledger fetchedCount
        patch = {
            "items": [{
                "session": "令和8年9月定例会",
                "meetingDate": "2026-09-12",
                "theme": "追加質問でadopted増加",
                "questionSummary": "質問",
                "answerSummary": "答弁",
                "officialUrl": "https://www.kasukabe-shigikai.jp/voices/20260912",
                "status": "confirmed",
            }]
        }
        patch_council_session(root=tmp, city_id="kasukabe", session_key="2026-09", patch_data=patch)
        led = build_ledger(root=tmp)
        cell = next(c for c in led["cells"] if c["cityId"] == "kasukabe" and c["sessionKey"] == "2026-09")
        self.assertEqual(cell["adopted"], 2)
        self.assertEqual(cell["fetchedCount"], 2)

        with self.assertRaises(ValueError):
            build_ledger(root=tmp, attempt_update={
                "cityId": "kasukabe", "sessionKey": "2026-09",
                "fetched": 1, "checkedAt": "2027-01-05",
            })

    def test_f05_idempotency_and_recurring_maintenance_window(self):
        tmp = self._make_repo()
        cmd = [
            sys.executable, str(ROOT / "scripts/build_ledger.py"),
            "--root", str(tmp),
            "--record-attempt",
            "--city", "ageo", "--session", "2026-12",
            "--population", "1", "--fetched", "1",
            "--checked-at", "2026-12-27",
            "--attempt-id", "run-001",
        ]
        r1 = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(r1.returncode, 0, r1.stderr)
        snap1 = (tmp / "state/collection-ledger.json").read_text(encoding="utf-8")
        c1 = next(c for c in json.loads(snap1)["cells"] if c["cityId"] == "ageo" and c["sessionKey"] == "2026-12")
        self.assertEqual(c1["attempts"], 2)
        self.assertEqual(c1["lastAttemptKey"], "id:run-001")

        # Repeating the exact same attempt must be byte-identical and not bump attempts
        r2 = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(r2.returncode, 0, r2.stderr)
        snap2 = (tmp / "state/collection-ledger.json").read_text(encoding="utf-8")
        self.assertEqual(snap1, snap2)

        # A distinct attempt-id increments attempts
        cmd3 = list(cmd[:-1]) + ["run-002"]
        r3 = subprocess.run(cmd3, capture_output=True, text=True)
        self.assertEqual(r3.returncode, 0, r3.stderr)
        c3 = next(c for c in json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))["cells"]
                  if c["cityId"] == "ageo" and c["sessionKey"] == "2026-12")
        self.assertEqual(c3["attempts"], 3)

        # Recurring maintenance window shifts both 2026/2027 and 2027/2028 year-end dates
        self.assertEqual(default_next_check_at("ageo", "2026-12-25"), "2027-01-05")
        self.assertEqual(default_next_check_at("ageo", "2027-12-25"), "2028-01-05")

    def test_f05_parallel_record_attempts_and_merge_dir_no_lost_updates(self):
        tmp = self._make_repo()
        p1 = subprocess.Popen(
            [
                sys.executable, str(ROOT / "scripts/build_ledger.py"),
                "--root", str(tmp), "--record-attempt",
                "--city", "kasukabe", "--session", "2026-12",
                "--checked-at", "2027-01-05", "--population", "1", "--fetched", "1",
                "--attempt-id", "par-k-1",
            ],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        p2 = subprocess.Popen(
            [
                sys.executable, str(ROOT / "scripts/build_ledger.py"),
                "--root", str(tmp), "--record-attempt",
                "--city", "ageo", "--session", "2026-12",
                "--checked-at", "2027-01-06", "--population", "1", "--fetched", "1",
                "--attempt-id", "par-a-1",
            ],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        out1, err1 = p1.communicate()
        out2, err2 = p2.communicate()
        self.assertEqual(p1.returncode, 0, err1 + out1)
        self.assertEqual(p2.returncode, 0, err2 + out2)

        led = json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        ck = next(c for c in led["cells"] if c["cityId"] == "kasukabe" and c["sessionKey"] == "2026-12")
        ca = next(c for c in led["cells"] if c["cityId"] == "ageo" and c["sessionKey"] == "2026-12")
        self.assertEqual(ck["lastAttemptKey"], "id:par-k-1")
        self.assertEqual(ca["lastAttemptKey"], "id:par-a-1")

        # --merge-attempts-dir merges multiple files idempotently
        mdir = tmp / "attempts_dir"
        mdir.mkdir()
        (mdir / "k.json").write_text(json.dumps({
            "cityId": "kasukabe", "sessionKey": "2027-03", "checkedAt": "2027-03-01",
            "attemptId": "merge-k-1", "fetchError": "maintenance",
        }), encoding="utf-8")
        (mdir / "a.json").write_text(json.dumps({
            "cityId": "ageo", "sessionKey": "2027-03", "checkedAt": "2027-03-01",
            "attemptId": "merge-a-1", "population": 0, "fetched": 0, "confirmedZero": True,
        }), encoding="utf-8")
        r_m = subprocess.run(
            [sys.executable, str(ROOT / "scripts/build_ledger.py"), "--root", str(tmp), "--merge-attempts-dir", str(mdir)],
            capture_output=True, text=True,
        )
        self.assertEqual(r_m.returncode, 0, r_m.stderr)
        snap_m1 = (tmp / "state/collection-ledger.json").read_text(encoding="utf-8")
        r_m2 = subprocess.run(
            [sys.executable, str(ROOT / "scripts/build_ledger.py"), "--root", str(tmp), "--merge-attempts-dir", str(mdir)],
            capture_output=True, text=True,
        )
        self.assertEqual(r_m2.returncode, 0, r_m2.stderr)
        self.assertEqual(snap_m1, (tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        led_m = json.loads(snap_m1)
        self.assertEqual(
            next(c for c in led_m["cells"] if c["cityId"] == "kasukabe" and c["sessionKey"] == "2027-03")["state"],
            "fetch_error",
        )
        self.assertEqual(
            next(c for c in led_m["cells"] if c["cityId"] == "ageo" and c["sessionKey"] == "2027-03")["state"],
            "confirmed_zero",
        )

    # ---- F-02 tests ----
    def test_f02_patch_council_preserves_hand_edits_other_cities_and_is_idempotent(self):
        tmp = self._make_repo()
        # Simulate a prior hand edit on ageo/2026-09 (custom pascoFields + facts)
        ageo_path = tmp / "data/council/ageo.json"
        kasukabe_before = (tmp / "data/council/kasukabe.json").read_text(encoding="utf-8")
        ageo_data = json.loads(ageo_path.read_text(encoding="utf-8"))
        ageo_202609 = next(i for i in ageo_data["items"] if i["sessionKey"] == "2026-09")
        ageo_202609["facts"].append("過去の手修正メモ")
        ageo_202612 = next(i for i in ageo_data["items"] if i["id"] == "ageo_20261208_dddddddddd")
        ageo_202612["pascoFields"] = ["DX・分析"]
        ageo_path.write_text(json.dumps(ageo_data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        patch_council_session(root=tmp, rebuild_index_only=True)

        # Patch only ageo/2026-12; omit facts/sources/pascoFields and include internal leak key
        patch = {
            "updatedAt": "2026-12-30",
            "retrievedAt": "2026-12-30T09:00:00+09:00",
            "items": [{
                "id": "ageo_20261208_dddddddddd",
                "answerSummary": "公式会議録で空洞調査を継続実施と答弁。",
                "officialUrl": "https://www.city.ageo.lg.jp/site/shigikai/062116012107.pdf",
                "status": "confirmed",
                "inferences": ["非公開メモは除去される"],
            }],
        }
        res1 = patch_council_session(root=tmp, city_id="ageo", session_key="2026-12", patch_data=patch)
        self.assertTrue(res1["changed"])
        self.assertEqual(res1["updated"], 1)
        self.assertNotIn("data/council/kasukabe.json", res1["writtenFiles"])

        # Other city file byte-identical
        self.assertEqual((tmp / "data/council/kasukabe.json").read_text(encoding="utf-8"), kasukabe_before)
        ageo_raw = json.loads(ageo_path.read_text(encoding="utf-8"))
        self.assertTrue(is_delta_city_payload(ageo_raw))
        self.assertEqual(ageo_raw.get("schemaVersion"), COUNCIL_DETAIL_SCHEMA_VERSION)
        _, _, merged_after = load_merged_council_by_city(tmp)
        ageo_after = merged_after["ageo"]
        # Other session hand edit preserved
        kept_09 = next(i for i in ageo_after["items"] if i["sessionKey"] == "2026-09")
        self.assertIn("過去の手修正メモ", kept_09["facts"])
        # Omitted field on patched record preserved, internal field dropped
        patched_12 = next(i for i in ageo_after["items"] if i["id"] == "ageo_20261208_dddddddddd")
        self.assertEqual(patched_12["status"], "confirmed")
        self.assertEqual(patched_12["pascoFields"], ["DX・分析"])
        self.assertNotIn("inferences", patched_12)
        self.assertTrue(patched_12["sources"])

        # Second identical run must be strictly idempotent (zero changes)
        snap_ageo = ageo_path.read_text(encoding="utf-8")
        snap_idx = (tmp / "data/council/index.json").read_text(encoding="utf-8")
        snap_man = (tmp / "data/manifest.json").read_text(encoding="utf-8")
        res2 = patch_council_session(root=tmp, city_id="ageo", session_key="2026-12", patch_data=patch)
        self.assertFalse(res2["changed"])
        self.assertEqual(res2["unchanged"], 1)
        self.assertEqual(ageo_path.read_text(encoding="utf-8"), snap_ageo)
        self.assertEqual((tmp / "data/council/index.json").read_text(encoding="utf-8"), snap_idx)
        self.assertEqual((tmp / "data/manifest.json").read_text(encoding="utf-8"), snap_man)

        # Validation passes after ledger rebuild
        led = build_ledger(root=tmp)
        (tmp / "state/collection-ledger.json").write_text(json.dumps(led, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        errors, _, _ = validate(tmp)
        self.assertEqual(errors, [])

    def test_f02_patch_undated_new_session_downgrade_guard_and_rollback(self):
        tmp = self._make_repo()
        # All-undated new session patch must succeed and be idempotent
        undated_patch = {
            "session": "令和9年3月定例会",
            "updatedAt": "2027-03-01",
            "items": [{
                "meetingDate": None,
                "theme": "日程未確定のテスト通告",
                "questionSummary": "通告のみ確認",
                "answerSummary": "未確認",
                "officialUrl": "https://www.city.ageo.lg.jp/site/shigikai/062116012107.html",
                "status": "unknown",
            }],
        }
        r1 = patch_council_session(root=tmp, city_id="ageo", session_key="2027-03", patch_data=undated_patch)
        self.assertEqual(r1["added"], 1)
        expected_id = make_council_id("ageo", "令和9年3月定例会", None, "日程未確定のテスト通告", seq=0)
        self.assertEqual(r1["addedIds"], [expected_id])

        r2 = patch_council_session(root=tmp, city_id="ageo", session_key="2027-03", patch_data=undated_patch)
        self.assertFalse(r2["changed"])
        self.assertEqual(r2["unchanged"], 1)

        # Status downgrade blocked by default and leaves files untouched
        ageo_before = (tmp / "data/council/ageo.json").read_text(encoding="utf-8")
        with self.assertRaises(ValueError):
            patch_council_session(
                root=tmp, city_id="ageo", session_key="2026-09",
                patch_data={"items": [{"id": "ageo_20260915_cccccccccc", "status": "provisional"}]},
            )
        self.assertEqual((tmp / "data/council/ageo.json").read_text(encoding="utf-8"), ageo_before)

        # Cross-session ID collision rejected
        with self.assertRaises(ValueError):
            patch_council_session(
                root=tmp, city_id="ageo", session_key="2026-12",
                patch_data={"items": [{"id": "ageo_20260915_cccccccccc", "theme": "別会期誤爆"}]},
            )

        # Invalid URL rolls back staged batch without altering any committed file
        with self.assertRaises(ValueError):
            patch_council_session(
                root=tmp, city_id="ageo", session_key="2027-03",
                patch_data={"items": [{"id": expected_id, "officialUrl": "javascript:alert(1)"}]},
            )
        self.assertEqual((tmp / "data/council/ageo.json").read_text(encoding="utf-8"), ageo_before)

    def test_tier_b_delta_validation_patch_diff_and_indent1_writers(self):
        legacy_dir = self._make_repo()
        # Normalize legacy_dir with Tier A default omissions (category/closed) first so comparison isolates delta format
        for cid in ("kasukabe", "ageo"):
            lp = legacy_dir / f"data/council/{cid}.json"
            lraw = json.loads(lp.read_text(encoding="utf-8"))
            for it in lraw["items"]:
                if it.get("category") in (None, "", "general-question"):
                    it.pop("category", None)
                if it.get("closed") is None:
                    it.pop("closed", None)
            lp.write_text(json.dumps(lraw, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        l_idx_p = legacy_dir / "data/council/index.json"
        l_idx = json.loads(l_idx_p.read_text(encoding="utf-8"))
        for it in l_idx["items"]:
            if it.get("closed") is None:
                it.pop("closed", None)
        l_idx_p.write_text(json.dumps(l_idx, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        sync_source_snapshots(root=legacy_dir, write=True)

        delta_dir = pathlib.Path(tempfile.mkdtemp(prefix="syn_delta_"))
        self._tmpdirs.append(delta_dir)
        shutil.copytree(legacy_dir, delta_dir, dirs_exist_ok=True)

        # Convert delta_dir city files to delta format
        for cid in ("kasukabe", "ageo"):
            cp = delta_dir / f"data/council/{cid}.json"
            raw = json.loads(cp.read_text(encoding="utf-8"))
            delta = build_delta_city_payload(raw["cityId"], raw["name"], raw["updatedAt"], raw["counts"], raw["items"])
            cp.write_text(json.dumps(delta, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        # Validate passes cleanly on delta repo
        errs, warns, summary = validate(delta_dir)
        self.assertEqual(errs, [], f"unexpected delta validation errors: {errs}")
        self.assertEqual(warns, [], f"unexpected delta validation warnings: {warns}")

        # Legacy vs delta diff_report produces zero council content/count changes
        diff_same = compute_diff(load_snapshot_from_dir(legacy_dir), load_snapshot_from_dir(delta_dir))
        self.assertEqual(diff_same["layers"]["council"]["added"], 0)
        self.assertEqual(diff_same["layers"]["council"]["removed"], 0)
        self.assertEqual(diff_same["layers"]["council"]["modified"], 0)

        # sync_source_snapshots reports 0 drifts on delta repo
        snap_res = sync_source_snapshots(root=delta_dir, check=True)
        self.assertEqual(snap_res["driftCount"], 0)

        # rebuild-index-only is strictly idempotent on delta repo (first call canonicalizes fixture sort order)
        patch_council_session(root=delta_dir, rebuild_index_only=True)
        idx_before = (delta_dir / "data/council/index.json").read_text(encoding="utf-8")
        rb = patch_council_session(root=delta_dir, rebuild_index_only=True)
        self.assertFalse(rb["changed"])
        self.assertEqual((delta_dir / "data/council/index.json").read_text(encoding="utf-8"), idx_before)

        # Duplicate index field injected into delta file must fail validation
        bad_dir = pathlib.Path(tempfile.mkdtemp(prefix="syn_delta_bad_"))
        self._tmpdirs.append(bad_dir)
        shutil.copytree(delta_dir, bad_dir, dirs_exist_ok=True)
        kp = bad_dir / "data/council/kasukabe.json"
        kdata = json.loads(kp.read_text(encoding="utf-8"))
        kdata["items"][0]["theme"] = "重複注入"
        kp.write_text(json.dumps(kdata, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        bad_errs, _, _ = validate(bad_dir)
        self.assertTrue(any("leaked or duplicated fields" in e for e in bad_errs), bad_errs)

        # write_baseline outputs indent=1
        bl_path = delta_dir / "state/validation-baseline.json"
        write_baseline(summary, bl_path, reason="indent=1 test")
        bl_raw = bl_path.read_text(encoding="utf-8")
        self.assertEqual(bl_raw, json.dumps(json.loads(bl_raw), ensure_ascii=False, indent=1) + "\n")

    def test_f02_build_council_data_undated_withdrawn_and_manifest_no_rollback(self):
        [undated] = convert([sample(id="ageo_undated_1", meetingDate=None, sessionKey="2027-03")])
        self.assertEqual(undated["sessionKey"], "2027-03")
        [withdrawn] = convert([sample(
            id="ageo_wd_1",
            status="provisional",
            progress="検討中",
            answerSummary="質問取り下げのため答弁なし。",
        )])
        self.assertEqual(withdrawn["closed"], "withdrawn")
        self.assertEqual(withdrawn["progress"], "未確認")
        self.assertEqual(withdrawn["progressBucket"], "未確認")

        # manifest.generatedAt must not roll back when council input updatedAt < bids.updatedAt
        tmp = self._make_repo()
        bp = tmp / "data/bids.json"
        bids = json.loads(bp.read_text(encoding="utf-8"))
        bids["updatedAt"] = "2027-01-20"
        bp.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")
        src_path = tmp / "ext_council.json"
        src_path.write_text(json.dumps({
            "updatedAt": "2026-12-27",
            "items": [sample(id="kasukabe_ext_1", cityId="kasukabe", sessionKey="2026-12")],
        }, ensure_ascii=False), encoding="utf-8")
        rc = build_council_main(["build_council_data.py", "--root", str(tmp), str(src_path)])
        self.assertEqual(rc, 0)
        man = json.loads((tmp / "data/manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(man["generatedAt"], "2027-01-20")
        self.assertEqual(man["layers"]["council"]["updatedAt"], "2026-12-27")

    # ---- M-04 tests ----
    def test_m04_staging_rollback_and_atomic_write_leaves_no_tmp(self):
        tmp = self._make_repo()
        target = tmp / "data/bids.json"
        original = target.read_text(encoding="utf-8")
        with self.assertRaises(RuntimeError):
            with StagingBatch(tmp) as batch:
                batch.stage_text("data/bids.json", '{"broken": true}\n')
                raise RuntimeError("simulated mid-flight failure")
        self.assertEqual(target.read_text(encoding="utf-8"), original)
        self.assertEqual(list((tmp / "data").glob("*.tmp")), [])

        atomic_write_text(target, original)
        self.assertEqual(target.read_text(encoding="utf-8"), original)
        self.assertEqual(list((tmp / "data").glob("*.tmp")), [])

    def test_m04_sync_manifest_check_update_and_idempotency(self):
        tmp = self._make_repo()
        bp = tmp / "data/bids.json"
        bids = json.loads(bp.read_text(encoding="utf-8"))
        bids["updatedAt"] = "2027-02-01"
        bp.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")

        chk_fail = sync_manifest(root=tmp, check_only=True)
        self.assertTrue(chk_fail["changed"])
        self.assertFalse(chk_fail["written"])

        upd = sync_manifest(root=tmp, check_only=False)
        self.assertTrue(upd["written"])
        self.assertEqual(upd["generatedAt"], "2027-02-01")
        snap1 = (tmp / "data/manifest.json").read_text(encoding="utf-8")

        upd2 = sync_manifest(root=tmp, check_only=False)
        self.assertFalse(upd2["changed"])
        self.assertEqual((tmp / "data/manifest.json").read_text(encoding="utf-8"), snap1)
        errors, _, _ = validate(tmp)
        self.assertEqual(errors, [])

    def test_m04_pwa_cache_consistency_and_diff_checks(self):
        tmp = self._make_repo()
        self._write_sw_fixture(tmp, sw_version="v3-1")
        errors, _, info = check_pwa_consistency(tmp)
        self.assertEqual(errors, [])
        self.assertEqual(info["swVersion"], "v3-1")
        self.assertTrue(info["dataGeneration"].startswith("2026-12-29:"))

        # Major version mismatch must fail
        self._write_sw_fixture(tmp, sw_version="v2-99")
        errs_maj, _, _ = check_pwa_consistency(tmp)
        self.assertTrue(any("major=" in e for e in errs_maj), errs_maj)

        # Missing required DATA cache entry must fail
        self._write_sw_fixture(tmp, sw_version="v3-1")
        sw_txt = (tmp / "sw.js").read_text(encoding="utf-8").replace('"./data/bids.json",\n', "")
        (tmp / "sw.js").write_text(sw_txt, encoding="utf-8")
        errs_data, _, _ = check_pwa_consistency(tmp)
        self.assertTrue(any("./data/bids.json" in e for e in errs_data), errs_data)

        # Diff check: shell change without VERSION bump fails; bumping VERSION passes
        before_dir = self._make_repo()
        after_dir = self._make_repo()
        self._write_sw_fixture(before_dir, sw_version="v3-1")
        self._write_sw_fixture(after_dir, sw_version="v3-1", extra_shell="// changed\n")
        before_files = {rel: (before_dir / rel).read_text(encoding="utf-8") for rel in ("sw.js", "assets/app.js", "data/manifest.json")}
        after_files = {rel: (after_dir / rel).read_text(encoding="utf-8") for rel in ("sw.js", "assets/app.js", "data/manifest.json")}
        d_err, _, _ = check_pwa_diff(before_files, after_files)
        self.assertTrue(any("VERSION must strictly increase" in e for e in d_err), d_err)

        self._write_sw_fixture(after_dir, sw_version="v3-2", extra_shell="// changed\n")
        after_files["sw.js"] = (after_dir / "sw.js").read_text(encoding="utf-8")
        d_ok, _, _ = check_pwa_diff(before_files, after_files)
        self.assertEqual(d_ok, [])

        # Diff check: manifest.generatedAt regression fails
        man_old = json.loads(before_files["data/manifest.json"])
        man_old["generatedAt"] = "2026-12-01"
        after_files_reg = dict(after_files)
        after_files_reg["data/manifest.json"] = json.dumps(man_old)
        d_reg, _, _ = check_pwa_diff(before_files, after_files_reg)
        self.assertTrue(any("generatedAt regressed" in e for e in d_reg), d_reg)


class CopilotBriefMdExportTest(unittest.TestCase):
    def test_full_export_covers_all_proposals_links_separation_and_no_leaks(self):
        proposals_doc = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))
        manifest = json.loads((ROOT / "data/manifest.json").read_text(encoding="utf-8"))
        r_chk = run_brief_md_cli(root=ROOT, generated_at="2026-12-29 14:00:00 +09:00", check=True)
        self.assertEqual(r_chk.returncode, 0, f"export_brief_md.mjs --check failed: {r_chk.stderr}\n{r_chk.stdout}")
        r_md = run_brief_md_cli(root=ROOT, generated_at="2026-12-29 14:00:00 +09:00")
        self.assertEqual(r_md.returncode, 0, r_md.stderr)
        md = r_md.stdout

        for marker in ("生成日時", "2026-12-29 14:00:00 +09:00", "データ基準日", "使い方", "社内Copilot", "商材情報", "公開情報のみ"):
            self.assertIn(marker, md)

        proposals = proposals_doc["items"]
        self.assertEqual(len(proposals), manifest["layers"]["proposals"]["count"])
        ordered_count = 0
        new_count = 0
        for p in proposals:
            self.assertIn(f"`{p['id']}`", md)
            self.assertIn(p["summary30"], md)
            self.assertIn(p["confidence"]["level"], md)
            self.assertIn(p["whyNow"]["planDx"], md)
            self.assertIn(p["whyNow"]["budgetBid"], md)
            for q in p.get("checkQuestions") or []:
                self.assertIn(q["text"], md)
            for u in p.get("unknowns") or []:
                self.assertIn(u, md)
            if p.get("isAlreadyOrdered") or p.get("aiState") == "ordered_follow":
                ordered_count += 1
            else:
                new_count += 1
        self.assertEqual(ordered_count + new_count, len(proposals))
        self.assertEqual(md.count("###### 【推測・仮説（公開情報からの整理）】"), len(proposals))
        self.assertEqual(md.count("###### 【事実（根拠原典リンク・公開記録）】"), len(proposals))
        self.assertIn("検討（実施決定ではない）", md)

        for cid in CITY_IDS:
            self.assertIn(f"{CITY_NAME_MAP[cid]}（{cid}）", md)
        self.assertEqual(md.count("### 直近の議会動向サマリ【事実】"), len(CITY_IDS))
        self.assertEqual(md.count("### 直近の入札動向サマリ【事実】"), len(CITY_IDS))

        links = MD_LINK_RE.findall(md)
        self.assertGreater(len(links), 0)
        self.assertTrue(any("#page=" in url for _, url in links))
        for line in md.splitlines():
            if "**施政方針**:" in line:
                self.assertNotIn("#page=", line, line)

        for tok in FORBIDDEN_VISIBLE_TOKENS:
            self.assertNotIn(tok, md)
        for p in proposals:
            inote = str(p.get("internalNote") or "").strip()
            if len(inote) >= 8:
                self.assertNotIn(inote, md, p["id"])

    def test_cli_city_output_and_invalid_city(self):
        proposals_items = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))["items"]
        target_city = CITY_IDS[0]
        city_props = [p for p in proposals_items if p["cityId"] == target_city]
        other_props = [p for p in proposals_items if p["cityId"] != target_city]

        with tempfile.TemporaryDirectory(prefix="brief_md_") as tmp:
            out_path = pathlib.Path(tmp) / "sub" / f"{target_city}.md"
            r_ok = run_brief_md_cli(root=ROOT, city=target_city, output=out_path, check=True)
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr + r_ok.stdout)
            text = out_path.read_text(encoding="utf-8")
            self.assertIn(f"{CITY_NAME_MAP[target_city]}（{target_city}・{len(city_props)}仮説）", text)
            for p in city_props:
                self.assertIn(f"`{p['id']}`", text)
            for p in other_props:
                self.assertNotIn(f"`{p['id']}`", text)

            r_bad = run_brief_md_cli(root=ROOT, city="unknown_city")
            self.assertNotEqual(r_bad.returncode, 0)


class Phase3MonitoringAndDiffTest(unittest.TestCase):
    def _make_repo(self, base_date="2026-12-29"):
        td = tempfile.TemporaryDirectory(prefix="p3_repo_")
        self.addCleanup(td.cleanup)
        return build_synthetic_repo(td.name, base_date=base_date)

    @staticmethod
    def _write_minimal_text_pdf(path, page_texts):
        """Write a valid minimal multi-page ASCII PDF readable by pdftotext/pdfinfo."""
        objs = []
        # 1: Catalog, 2: Pages, 3: Font (Helvetica)
        page_obj_ids = []
        content_obj_ids = []
        next_id = 4
        for _ in page_texts:
            page_obj_ids.append(next_id)
            content_obj_ids.append(next_id + 1)
            next_id += 2

        kids = " ".join(f"{pid} 0 R" for pid in page_obj_ids)
        objs.append(f"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
        objs.append(f"2 0 obj\n<< /Type /Pages /Kids [ {kids} ] /Count {len(page_texts)} >>\nendobj\n")
        objs.append("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n")

        for pid, cid, txt in zip(page_obj_ids, content_obj_ids, page_texts):
            if txt:
                safe = txt.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
                stream = f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET\n"
            else:
                stream = ""
            stream_bytes = stream.encode("latin-1")
            objs.append(
                f"{pid} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                f"/Resources << /Font << /F1 3 0 R >> >> /Contents {cid} 0 R >>\nendobj\n"
            )
            objs.append(
                f"{cid} 0 obj\n<< /Length {len(stream_bytes)} >>\nstream\n{stream}endstream\nendobj\n"
            )

        out = bytearray(b"%PDF-1.4\n")
        offsets = [0]
        for obj in objs:
            offsets.append(len(out))
            out.extend(obj.encode("latin-1"))
        xref_pos = len(out)
        out.extend(f"xref\n0 {len(offsets)}\n".encode("latin-1"))
        out.extend(b"0000000000 65535 f \n")
        for off in offsets[1:]:
            out.extend(f"{off:010d} 00000 n \n".encode("latin-1"))
        out.extend(
            f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("latin-1")
        )
        pathlib.Path(path).write_bytes(bytes(out))

    def test_m03_ledger_5_layers_idempotent_and_check_freshness(self):
        repo = self._make_repo()
        # 5-layer ledger & idempotency
        l1 = build_ledger(root=repo)
        (repo / "state/collection-ledger.json").write_text(
            json.dumps(l1, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
        )
        l2 = build_ledger(root=repo)
        self.assertEqual(l1, l2)
        self.assertEqual(l1["schemaVersion"], 3)
        self.assertEqual(l1["layer"], "all")
        self.assertEqual(set(l1["layers"].keys()), {"council", "bids", "budgets", "plans", "proposals"})

        # Clean freshness report on same day
        ok_rep = check_freshness(root=repo, today="2026-12-29")
        self.assertTrue(ok_rep["ok"], ok_rep["strictIssues"])

        # Introduce: stale plan section, fetch_error cell, overdue event, orderedRisk queue item
        pl_p = repo / "data/plans.json"
        pl = json.loads(pl_p.read_text(encoding="utf-8"))
        pl["items"][0]["dxPlan"]["retrievedAt"] = "2026-01-01"
        pl_p.write_text(json.dumps(pl, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        led_p = repo / "state/collection-ledger.json"
        led = json.loads(led_p.read_text(encoding="utf-8"))
        led["cells"][0]["state"] = "fetch_error"
        led["cells"][0]["nextCheckAt"] = "2026-12-01"
        led_p.write_text(json.dumps(led, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        src_p = repo / "config/sources.json"
        src = json.loads(src_p.read_text(encoding="utf-8"))
        src["scheduledEvents"] = [{
            "id": "ev_overdue",
            "cityId": "kasukabe",
            "layer": "plans",
            "dueDate": "2026-12-10",
            "status": "upcoming",
            "title": "テスト期限超過イベント",
            "sourceUrl": None,
        }]
        src_p.write_text(json.dumps(src, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        q_p = repo / "state/proposal-review-queue.json"
        q = json.loads(q_p.read_text(encoding="utf-8"))
        q["items"].append({
            "queueId": "cand:kasukabe_hazard_urgent:bids:999:bid_new:deadbeef",
            "sourceHash": "deadbeef",
            "status": "open",
            "priority": "high",
            "proposalId": "kasukabe_hazard_urgent",
            "orderedRisk": True,
        })
        q["summary"]["total"] = 1
        q["summary"]["open"] = 1
        q["summary"]["orderedRiskOpen"] = 1
        q_p.write_text(json.dumps(q, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        bad_rep = check_freshness(root=repo, today="2026-12-29")
        self.assertFalse(bad_rep["ok"])
        self.assertTrue(bad_rep["plans"]["staleSections"])
        self.assertTrue(bad_rep["ledger"]["fetchErrorCells"])
        self.assertTrue(bad_rep["ledger"]["overdueCells"])
        self.assertEqual(bad_rep["proposals"]["reviewQueue"]["orderedRiskOpen"], 1)
        self.assertTrue(bad_rep["events"]["overdue"])

        r_cli = subprocess.run(
            [sys.executable, "scripts/check_freshness.py", "--root", str(repo), "--today", "2026-12-29", "--strict", "--format", "json"],
            cwd=ROOT, capture_output=True, text=True,
        )
        self.assertEqual(r_cli.returncode, 1)
        parsed = json.loads(r_cli.stdout)
        self.assertFalse(parsed["ok"])

    def test_m06_budget_id_fiscal_year_snapshot_and_embedded_scan(self):
        repo = self._make_repo()
        # 1. Missing fiscalYear / duplicate budget item id fail validation
        bp = repo / "data/budgets.json"
        bud = json.loads(bp.read_text(encoding="utf-8"))
        del bud["items"][0]["fiscalYear"]
        bud["items"][0]["items"][1]["id"] = bud["items"][0]["items"][0]["id"]
        bp.write_text(json.dumps(bud, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        errs, _, _ = validate(root=repo)
        joined = "\n".join(errs)
        self.assertIn("fiscalYear", joined)
        self.assertIn("duplicate budget item id", joined)

        # 2. Stable budget item ID tracks rename as modified_items (not remove+add)
        before_dir = self._make_repo()
        after_dir = self._make_repo()
        abp = after_dir / "data/budgets.json"
        abud = json.loads(abp.read_text(encoding="utf-8"))
        abud["items"][0]["items"][0]["name"] = "道路橋梁長寿命化事業（改称後）"
        abp.write_text(json.dumps(abud, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        imp = analyze_impact(load_impact_snapshot(before_dir), load_impact_snapshot(after_dir))
        self.assertEqual(imp["sourceChanges"]["budgets"]["modified_items"], 1)
        self.assertEqual(imp["sourceChanges"]["budgets"]["added_items"], 0)
        self.assertEqual(imp["sourceChanges"]["budgets"]["removed_items"], 0)
        self.assertGreater(imp["summary"]["snapshotDriftCount"], 0)
        self.assertTrue(
            any(d["sourceId"] == "kasukabe:bud_kasukabe_2026_road_life" for d in imp["directImpacts"])
        )

        # 3. scan_embedded_references catches unlinked budget amounts & empty known_amounts
        scan_dir = self._make_repo()
        pp = scan_dir / "data/proposals.json"
        props = json.loads(pp.read_text(encoding="utf-8"))
        # Pick proposal with empty bids/budgets -> inject stray amount
        target = props["items"][0]
        target["evidenceRefs"]["bids"] = []
        target["evidenceRefs"]["budgets"] = []
        target["planSources"] = target["planSources"]
        target["summary30"] = "令和8年度に新規委託1,234万円が検討されているとの公表資料あり。"
        # Remove reverse budget link too
        sbp = scan_dir / "data/budgets.json"
        sbud = json.loads(sbp.read_text(encoding="utf-8"))
        for city in sbud["items"]:
            for it in city["items"]:
                it["proposalIds"] = [x for x in it.get("proposalIds", []) if x != target["id"]]
        sbp.write_text(json.dumps(sbud, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        pp.write_text(json.dumps(props, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        from analyze_impact import scan_embedded_references
        emb = scan_embedded_references(load_impact_snapshot(scan_dir))
        self.assertTrue(any(d["proposalId"] == target["id"] and d["rawAmount"] == "1,234万円" for d in emb["amountDrifts"]))

        # Also: same-city unlinked budget amount (22,000千円) must NOT mask drift
        target["summary30"] = "別案件の記載として22,000千円が残っている可能性がある。"
        pp.write_text(json.dumps(props, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        emb2 = scan_embedded_references(load_impact_snapshot(scan_dir))
        self.assertTrue(any(d["proposalId"] == target["id"] and d["rawAmount"] == "22,000千円" for d in emb2["amountDrifts"]))

        # 4. sync_source_snapshots --check detects drift and --write restores idempotently
        snap_res1 = sync_source_snapshots(root=after_dir, check=True)
        self.assertGreater(snap_res1["driftCount"], 0)
        snap_w1 = sync_source_snapshots(root=after_dir, write=True)
        self.assertTrue(snap_w1["written"])
        snap_w2 = sync_source_snapshots(root=after_dir, write=True)
        self.assertFalse(snap_w2["written"])
        snap_c2 = sync_source_snapshots(root=after_dir, check=True)
        self.assertEqual(snap_c2["driftCount"], 0)

    @unittest.skipUnless(
        _has_pdf_text_extractor(),
        "requires pdftotext/pdfinfo or pypdf for real-PDF text extraction",
    )
    def test_m06_verify_plan_pages_with_real_pdfs(self):
        repo = self._make_repo()
        pdf_dir = repo / "tmp_pdfs"
        pdf_dir.mkdir()
        comp_pdf = pdf_dir / "comp.pdf"
        self._write_minimal_text_pdf(comp_pdf, ["Cover page text", "Road maintenance target 2027", ""])

        pp = repo / "data/proposals.json"
        props = json.loads(pp.read_text(encoding="utf-8"))
        base_prop = props["items"][0]
        props["items"] = [
            {
                **base_prop,
                "id": "p_ok",
                "planSources": [{
                    "ref": "kasukabe:comprehensivePlan",
                    "pdfUrl": "https://www.city.kasukabe.lg.jp/plan/comp.pdf",
                    "pdfPage": 2,
                    "printedPage": "2",
                    "quote": "ROAD  MAINTENANCE   target",
                    "note": "ok",
                }],
            },
            {
                **base_prop,
                "id": "p_shift",
                "planSources": [{
                    "ref": "kasukabe:comprehensivePlan",
                    "pdfUrl": "https://www.city.kasukabe.lg.jp/plan/comp.pdf",
                    "pdfPage": 1,
                    "printedPage": "1",
                    "quote": "Road maintenance target 2027",
                    "note": "shifted",
                }],
            },
            {
                **base_prop,
                "id": "p_missing",
                "planSources": [{
                    "ref": "kasukabe:comprehensivePlan",
                    "pdfUrl": "https://www.city.kasukabe.lg.jp/plan/comp.pdf",
                    "pdfPage": 2,
                    "printedPage": "2",
                    "quote": "NONEXISTENT PHRASE XYZ",
                    "note": "missing",
                }],
            },
            {
                **base_prop,
                "id": "p_oob",
                "planSources": [{
                    "ref": "kasukabe:comprehensivePlan",
                    "pdfUrl": "https://www.city.kasukabe.lg.jp/plan/comp.pdf",
                    "pdfPage": 9,
                    "printedPage": "9",
                    "quote": "anything",
                    "note": "oob",
                }],
            },
            {
                **base_prop,
                "id": "p_img",
                "planSources": [{
                    "ref": "kasukabe:comprehensivePlan",
                    "pdfUrl": "https://www.city.kasukabe.lg.jp/plan/comp.pdf",
                    "pdfPage": 3,
                    "printedPage": "3",
                    "quote": "scanned text",
                    "note": "blank/image",
                }],
            },
        ]
        pp.write_text(json.dumps(props, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        rep = verify_plan_pages(root=repo, pdf_dir=str(pdf_dir), search_window=2)
        by_id = {r["ownerId"]: r for r in rep["results"]}
        self.assertEqual(by_id["p_ok"]["status"], "ok")
        self.assertEqual(by_id["p_shift"]["status"], "page_shifted")
        self.assertEqual(by_id["p_shift"]["foundOnPages"], [2])
        self.assertEqual(by_id["p_missing"]["status"], "quote_not_found")
        self.assertEqual(by_id["p_oob"]["status"], "page_out_of_range")
        self.assertEqual(by_id["p_img"]["status"], "unverifiable_image_pdf")
        self.assertEqual(rep["failCount"], 3)

    def test_m07_diff_report_content_changes_all_layers_and_duplicate_keys(self):
        before_dir = self._make_repo()
        after_dir = self._make_repo()

        # plans: mayorPolicy status + pdfUrl
        pl_p = after_dir / "data/plans.json"
        pl = json.loads(pl_p.read_text(encoding="utf-8"))
        pl["items"][0]["mayorPolicy"]["status"] = "ACCEPTED_ALTERNATIVE"
        pl["items"][0]["dxPlan"]["pdfUrl"] = "https://www.city.kasukabe.lg.jp/dx/dx_v2.pdf"
        pl_p.write_text(json.dumps(pl, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        # bids: amount, winner, verificationStatus
        bi_p = after_dir / "data/bids.json"
        bi = json.loads(bi_p.read_text(encoding="utf-8"))
        bi["items"][0]["amount"] = 9999000
        bi["items"][0]["winner"] = "株式会社新落札者"
        bi["items"][0]["verificationStatus"] = "VERIFIED_CORRECTED"
        # Add duplicate recordKey to verify duplicate alert
        bi["items"].append(dict(bi["items"][0]))
        bi_p.write_text(json.dumps(bi, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        # council detail: answerSummary + officialUrl
        cd_p = after_dir / "data/council/kasukabe.json"
        cd = json.loads(cd_p.read_text(encoding="utf-8"))
        cd["items"][0]["answerSummary"] = "修正後の公式答弁本文"
        cd["items"][0]["officialUrl"] = "https://example.lg.jp/minutes/updated"
        cd_p.write_text(json.dumps(cd, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        # product keywords: priority + keywords add/remove + officialUrl
        pk_p = after_dir / "config/product-keywords.json"
        pk = json.loads(pk_p.read_text(encoding="utf-8"))
        pk["items"][0]["priority"] = "通常"
        pk["items"][0]["officialUrl"] = "https://www.pasco.co.jp/biz/sample/"
        pk["items"][0]["keywords"].append("新商材キーワード")
        pk_p.write_text(json.dumps(pk, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        # budgets item amount change
        bu_p = after_dir / "data/budgets.json"
        bu = json.loads(bu_p.read_text(encoding="utf-8"))
        bu["items"][0]["items"][0]["amount"] = "25,000千円"
        bu_p.write_text(json.dumps(bu, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        diff = compute_diff(load_snapshot_from_dir(before_dir), load_snapshot_from_dir(after_dir))
        md = render_markdown(diff, "before", "after", generated_at="2026-12-29 12:00:00")
        self.assertIn("ACCEPTED_ALTERNATIVE", md)
        self.assertIn("dx_v2.pdf", md)
        self.assertIn("9999000", md)
        self.assertIn("株式会社新落札者", md)
        self.assertIn("VERIFIED_CORRECTED", md)
        self.assertIn("修正後の公式答弁本文", md)
        self.assertIn("minutes/updated", md)
        self.assertIn("+新商材キーワード", md)
        self.assertIn("https://www.pasco.co.jp/biz/sample/", md)
        self.assertIn("25,000千円", md)
        self.assertIn("重複キー", md)
        self.assertIn("product_keywords", md)


class TestAppMetaAndPhase4(unittest.TestCase):
    def test_app_meta_schema_and_city_order(self):
        expected_cities = [
            "kasukabe", "ageo", "iruma", "tokorozawa", "hanno",
            "sayama", "tsurugashima", "hidaka", "kawajima",
        ]
        self.assertEqual(CITY_IDS, expected_cities)
        self.assertEqual(APP_META["urlSpecificity"]["defaultFallback"], "list")
        self.assertNotEqual(APP_META["urlSpecificity"]["defaultFallback"], "direct")
        self.assertEqual(APP_META["storageKeys"]["notes"], "msl_v254_user_notes")
        self.assertEqual(APP_META["storageKeys"]["reports"], "msl_v254_reports")
        self.assertEqual(APP_META["storageKeys"]["settings"], "msl_v254_settings")
        self.assertTrue(FORBIDDEN_VISIBLE_TOKENS)
        self.assertTrue(FORBIDDEN_DEBUG_TOKENS)
        # Ensure dead legacy bid actions are NOT in urlSpecificity rules
        rules_blob = json.dumps(APP_META["urlSpecificity"], ensure_ascii=False).lower()
        for dead in ("kk402showaction", "kb402showaction", "kf000showaction"):
            self.assertNotIn(dead, rules_blob)

    def test_build_app_meta_sync_and_idempotency(self):
        self.assertFalse(build_app_meta(root=ROOT, check_only=True)["changed"])
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            (tmp / "config").mkdir()
            (tmp / "assets").mkdir()
            shutil.copy2(ROOT / "config/app-meta.json", tmp / "config/app-meta.json")
            r1 = build_app_meta(root=tmp)
            self.assertTrue(r1["written"])
            c1 = (tmp / "assets/app-meta.js").read_text(encoding="utf-8")
            r2 = build_app_meta(root=tmp)
            self.assertFalse(r2["changed"])
            self.assertFalse(r2["written"])
            c2 = (tmp / "assets/app-meta.js").read_text(encoding="utf-8")
            self.assertEqual(c1, c2)

    def test_classify_url_specificity_safe_fallback_and_data_priority(self):
        # Legacy dead electronic bidding action URLs must fall back safely to "list"
        for action in ("KK402ShowAction", "KB402ShowAction", "KF000ShowAction"):
            self.assertEqual(
                classify_url_specificity(f"https://example.lg.jp/ebid/{action}?id=1", "bids"),
                "list",
                action,
            )
        # Unknown non-PDF URL must never default to "direct"
        self.assertEqual(
            classify_url_specificity("https://example.lg.jp/unknown/page.html", "plans"),
            "list",
        )
        self.assertEqual(
            classify_url_specificity("https://example.lg.jp/unknown/page.html", "proposals"),
            "list",
        )
        # Non-council PDFs (including #page=N fragment) are "direct", council PDFs stay "list"
        self.assertEqual(
            classify_url_specificity("https://example.lg.jp/plan/dx.pdf#page=3", "plans"),
            "direct",
        )
        self.assertEqual(
            classify_url_specificity("https://www.city.hanno.lg.jp/0812situmon.pdf", "council"),
            "list",
        )
        # Data-side directLinkStatus & sources[].specificity take priority over URL guessing
        bid_item = {
            "officialUrl": "https://example.lg.jp/unknown/result.html",
            "directLinkStatus": "direct_page_verified",
            "sources": [],
        }
        self.assertEqual(classify_url_specificity(bid_item["officialUrl"], "bids", item=bid_item), "direct")
        bid_portal = {
            "officialUrl": "https://example.lg.jp/docs/some.pdf",
            "directLinkStatus": "portal_only",
            "sources": [],
        }
        self.assertEqual(classify_url_specificity(bid_portal["officialUrl"], "bids", item=bid_portal), "portal")
        src_item = {
            "officialUrl": "https://example.lg.jp/docs/list.html",
            "sources": [{"url": "https://example.lg.jp/docs/list.html", "specificity": "direct"}],
        }
        self.assertEqual(classify_url_specificity(src_item["officialUrl"], "council", item=src_item), "direct")

    def test_validate_workflow_present_and_complete(self):
        wf_path = ROOT / ".github" / "workflows" / "validate.yml"
        self.assertTrue(wf_path.exists(), ".github/workflows/validate.yml must exist")
        wf_text = wf_path.read_text(encoding="utf-8")
        for token in (
            "pull_request:",
            "push:",
            "schedule:",
            "scripts/validate_data.py",
            "scripts/build_app_meta.py --check",
            "scripts/sync_manifest.py --check",
            "scripts/check_pwa_cache.py",
            "scripts/check_freshness.py",
            "scripts/check_freshness.py --strict",
            "python3 -m unittest discover -s tests -v",
            "node tests/test_ui_critical_fixes.mjs",
        ):
            self.assertIn(token, wf_text, f"validate.yml missing {token!r}")


class CliScriptsExitCodeTest(unittest.TestCase):
    """Verify CLI exit codes and error handling for previously untested scripts."""

    def _run(self, script_name, *args):
        return subprocess.run(
            [sys.executable, str(ROOT / "scripts" / script_name), *args],
            capture_output=True,
            text=True,
        )

    def test_sync_source_snapshots_cli_check_drift_write_and_error(self):
        r_ok = self._run("sync_source_snapshots.py", "--root", str(ROOT), "--check", "--format", "json")
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
        payload = json.loads(r_ok.stdout)
        self.assertEqual(payload["driftCount"], 0)

        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            for d in ("data", "state", "config"):
                shutil.copytree(ROOT / d, tmp / d)
            snap_path = tmp / "state" / "proposal-source-snapshots.json"
            snaps = json.loads(snap_path.read_text(encoding="utf-8"))
            first_key = next(iter(snaps["snapshots"]))
            first_entry = snaps["snapshots"][first_key]
            # Tamper with the first layer hash map to force a drift.
            tampered = False
            for k, v in first_entry.items():
                if isinstance(v, dict) and v:
                    sub_k = next(iter(v))
                    if isinstance(v[sub_k], str):
                        v[sub_k] = "00000000"
                        tampered = True
                        break
            if not tampered:
                snaps["snapshots"][first_key] = {"tampered": "00000000"}
            snap_path.write_text(json.dumps(snaps, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

            r_drift = self._run("sync_source_snapshots.py", "--root", str(tmp), "--check", "--format", "json")
            self.assertEqual(r_drift.returncode, 1, r_drift.stdout)
            self.assertGreater(json.loads(r_drift.stdout)["driftCount"], 0)

            r_write = self._run("sync_source_snapshots.py", "--root", str(tmp), "--write", "--format", "json")
            self.assertEqual(r_write.returncode, 0, r_write.stderr)

            r_clean = self._run("sync_source_snapshots.py", "--root", str(tmp), "--check", "--format", "json")
            self.assertEqual(r_clean.returncode, 0, r_clean.stderr)
            self.assertEqual(json.loads(r_clean.stdout)["driftCount"], 0)

            r_missing = self._run("sync_source_snapshots.py", "--root", str(tmp / "nonexistent"), "--check")
            self.assertEqual(r_missing.returncode, 1)

    def test_verify_plan_pages_cli_ok_and_bad_pdf_map(self):
        r_ok = self._run("verify_plan_pages.py", "--root", str(ROOT), "--format", "json")
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
        report = json.loads(r_ok.stdout)
        self.assertGreater(report["totalTargets"], 0)
        self.assertEqual(report["failCount"], 0)

        with tempfile.TemporaryDirectory() as td:
            bad_map = pathlib.Path(td) / "bad_map.json"
            bad_map.write_text('["not", "an", "object"]\n', encoding="utf-8")
            r_bad = self._run("verify_plan_pages.py", "--root", str(ROOT), "--pdf-map", str(bad_map))
            self.assertEqual(r_bad.returncode, 2)

    def test_analyze_impact_cli_ok_and_missing_pair_arg(self):
        r_ok = self._run("analyze_impact.py", "--before-dir", str(ROOT), "--after-dir", str(ROOT), "--format", "json")
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
        payload = json.loads(r_ok.stdout)
        self.assertIn("directImpacts", payload)
        self.assertIn("candidateImpacts", payload)
        self.assertIn("summary", payload)

        r_bad = self._run("analyze_impact.py", "--before-dir", str(ROOT))
        self.assertEqual(r_bad.returncode, 2)

    def test_diff_report_cli_ok_and_missing_pair_arg(self):
        r_ok = self._run("diff_report.py", "--before-dir", str(ROOT), "--after-dir", str(ROOT), "--format", "json")
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
        payload = json.loads(r_ok.stdout)
        self.assertIn("layers", payload)

        r_bad = self._run("diff_report.py", "--before-dir", str(ROOT))
        self.assertEqual(r_bad.returncode, 2)

    def test_patch_council_session_cli_dry_run_and_errors(self):
        r_ok = self._run(
            "patch_council_session.py",
            "--root", str(ROOT),
            "--rebuild-index-only",
            "--dry-run",
            "--format", "json",
        )
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
        payload = json.loads(r_ok.stdout)
        self.assertIs(payload["dryRun"], True)
        self.assertIs(payload["changed"], False)

        r_no_args = self._run("patch_council_session.py", "--root", str(ROOT))
        self.assertEqual(r_no_args.returncode, 2)

        with tempfile.TemporaryDirectory() as td:
            missing_input = pathlib.Path(td) / "missing_patch.json"
            r_missing = self._run(
                "patch_council_session.py",
                "--root", str(ROOT),
                "--city", "ageo",
                "--session", "2026-12",
                "--input", str(missing_input),
            )
            self.assertEqual(r_missing.returncode, 1)

    def test_build_council_data_cli_errors(self):
        r_no_args = self._run("build_council_data.py")
        self.assertEqual(r_no_args.returncode, 2)

        with tempfile.TemporaryDirectory() as td:
            r_missing = self._run("build_council_data.py", str(pathlib.Path(td) / "missing_source.json"))
            self.assertNotEqual(r_missing.returncode, 0)


class Stage1AutomationFixTests(unittest.TestCase):
    """Tests for Stage 1 fixes: A-01, A-02, A-03, A-04, A-07."""

    def _make_repo(self):
        tmp = build_synthetic_repo()
        self.addCleanup(shutil.rmtree, tmp, True)
        return tmp

    def test_a01_analyze_impact_open_date_unverified_council_norm_and_summary(self):
        before_dir = self._make_repo()
        after_dir = self._make_repo()

        # Add: (1) old 2022 VERIFIED bid, (2) recent UNVERIFIED bid, (3) recent VERIFIED unlinked PK bid
        bp = after_dir / "data/bids.json"
        bids = json.loads(bp.read_text(encoding="utf-8"))
        bids["items"].extend([
            {
                "recordKey": "設計・調査・測量|春日部市|910001",
                "controlNo": "910001",
                "cityId": "kasukabe",
                "category": "設計・調査・測量",
                "openDate": "2022-06-15",
                "title": "市道ハザードマップ作成業務",
                "office": "防災課",
                "winner": "テスト航測株式会社",
                "amount": 3000000,
                "amountBasis": "total",
                "contractStatus": "UNKNOWN",
                "directLinkStatus": "portal_only",
                "verificationStatus": "VERIFIED",
                "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
            },
            {
                "recordKey": "設計・調査・測量|春日部市|910002",
                "controlNo": "910002",
                "cityId": "kasukabe",
                "category": "設計・調査・測量",
                "openDate": "2026-12-20",
                "title": "市道ハザードマップ未照合案件",
                "office": "防災課",
                "winner": "テスト航測株式会社",
                "amount": 4000000,
                "amountBasis": "total",
                "contractStatus": "UNKNOWN",
                "directLinkStatus": "portal_only",
                "verificationStatus": "UNVERIFIED",
                "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
            },
            {
                "recordKey": "設計・調査・測量|春日部市|910003",
                "controlNo": "910003",
                "cityId": "kasukabe",
                "category": "設計・調査・測量",
                "openDate": "2026-12-25",
                "title": "路面下空洞調査業務（新規商材候補）",
                "office": "維持課",
                "winner": "テスト航測株式会社",
                "amount": 5000000,
                "amountBasis": "total",
                "contractStatus": "UNKNOWN",
                "directLinkStatus": "portal_only",
                "verificationStatus": "VERIFIED",
                "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
            },
        ])
        bp.write_text(json.dumps(bids, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        # Omit default council category/closed in after_dir (must NOT cause spurious directImpacts)
        kp = after_dir / "data/council/kasukabe.json"
        kdata = json.loads(kp.read_text(encoding="utf-8"))
        for it in kdata["items"]:
            it.pop("category", None)
            if it.get("closed") is None:
                it.pop("closed", None)
        kp.write_text(json.dumps(kdata, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        before_snap = load_impact_snapshot(before_dir)
        after_snap = load_impact_snapshot(after_dir)

        # Default: 365-day window & UNVERIFIED excluded & product_keyword_match orderedRisk=False
        rep = analyze_impact(before_snap, after_snap, today="2026-12-30")
        self.assertEqual(rep["sourceChanges"]["council"]["modified"], 0)
        self.assertEqual(rep["summary"]["directCount"], 0)
        self.assertEqual(rep["filterStats"]["skippedOldBids"], 1)
        self.assertEqual(rep["filterStats"]["skippedUnverifiedBids"], 1)
        cand_sids = {c["sourceId"] for c in rep["candidateImpacts"]}
        self.assertNotIn("設計・調査・測量|春日部市|910001", cand_sids)
        self.assertNotIn("設計・調査・測量|春日部市|910002", cand_sids)
        self.assertIn("設計・調査・測量|春日部市|910003", cand_sids)
        pk_hit = next(c for c in rep["candidateImpacts"] if c["sourceId"] == "設計・調査・測量|春日部市|910003")
        self.assertEqual(pk_hit["kind"], "product_keyword_match")
        self.assertFalse(pk_hit["orderedRisk"])
        self.assertEqual(rep["summary"]["orderedRiskCount"], 0)

        # With include_unverified_bids=True: 910002 included as low priority with orderedRisk=False
        rep_unv = analyze_impact(before_snap, after_snap, today="2026-12-30", include_unverified_bids=True)
        unv_hit = next((c for c in rep_unv["candidateImpacts"] if c["sourceId"] == "設計・調査・測量|春日部市|910002"), None)
        self.assertIsNotNone(unv_hit)
        self.assertEqual(unv_hit["priority"], "low")
        self.assertFalse(unv_hit["orderedRisk"])

        # Summary separation excludes product_keyword_match (proposalId=None) and resolved items
        merged_q = merge_review_queue(None, rep_unv, "before", "after", "2026-12-30")
        summary_obj = build_review_queue_summary(merged_q)
        self.assertEqual(summary_obj["schemaVersion"], 1)
        self.assertEqual(summary_obj["summary"], merged_q["summary"])
        self.assertTrue(all(it.get("proposalId") for it in summary_obj["items"]))
        self.assertFalse(any(it.get("sourceId") == "設計・調査・測量|春日部市|910003" for it in summary_obj["items"]))

    def test_a02_committed_split_bids_structure_size_and_lossless_merge(self):
        idx_path = ROOT / "data/bids/index.json"
        self.assertTrue(idx_path.exists())
        self.assertFalse((ROOT / "data/bids.json").exists())
        self.assertLess(idx_path.stat().st_size, 750_000, "bids/index.json should be slim (<750KB)")

        idx = json.loads(idx_path.read_text(encoding="utf-8"))
        self.assertEqual(idx.get("schemaVersion"), BIDS_DETAIL_SCHEMA_VERSION)
        self.assertEqual(idx.get("format"), BIDS_INDEX_FORMAT)
        self.assertEqual(len(idx["items"]), idx["counts"]["total"])
        for it in idx["items"]:
            self.assertTrue(set(it).issubset(BID_INDEX_FIELDS_SET), set(it) - BID_INDEX_FIELDS_SET)
            for detail_only in ("participants", "verificationNote", "directLinkReason", "sources"):
                self.assertNotIn(detail_only, it)

        detail_total = 0
        for c in idx["cities"]:
            det_path = ROOT / f"data/bids/{c['cityId']}.json"
            self.assertTrue(det_path.exists())
            det = json.loads(det_path.read_text(encoding="utf-8"))
            self.assertEqual(det.get("schemaVersion"), BIDS_DETAIL_SCHEMA_VERSION)
            self.assertEqual(det.get("format"), BIDS_DETAIL_FORMAT)
            self.assertEqual(len(det["items"]), det["counts"]["total"])
            for dit in det["items"]:
                self.assertTrue(set(dit).issubset(BID_DETAIL_STORAGE_FIELDS), set(dit) - BID_DETAIL_STORAGE_FIELDS)
            detail_total += len(det["items"])
        self.assertEqual(detail_total, len(idx["items"]))

        merged = load_bids_merged(ROOT)
        self.assertEqual(len(merged["items"]), len(idx["items"]))
        self.assertTrue(any(isinstance(b.get("participants"), list) and len(b["participants"]) > 0 for b in merged["items"]))
        self.assertTrue(any(b.get("verificationNote") for b in merged["items"]))
        self.assertTrue(any(b.get("sources") for b in merged["items"]))

    def test_a03_patch_bids_dry_run_idempotent_guards_and_cross_channel_merge(self):
        tmp = self._make_repo()
        # Convert synthetic repo bids to split format to test split-mode patch_bids
        orig_bids = json.loads((tmp / "data/bids.json").read_text(encoding="utf-8"))
        # Set 900001 to portal_only / UNKNOWN initially so we verify cross-channel promotion
        orig_bids["items"][0]["directLinkStatus"] = "portal_only"
        orig_bids["items"][0]["officialUrl"] = "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html"
        orig_bids["items"][0]["contractStatus"] = "UNKNOWN"
        orig_bids["items"][0]["sources"] = [{
            "kind": "portal",
            "specificity": "portal",
            "url": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
            "label": "埼玉県電子入札総合案内",
        }]
        cities = [("kasukabe", "春日部市"), ("ageo", "上尾市")]
        idx_p, city_ps = split_bids_payload(orig_bids, cities)
        (tmp / "data/bids").mkdir(parents=True, exist_ok=True)
        (tmp / "data/bids/index.json").write_text(json.dumps(idx_p, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        for cid, cp in city_ps.items():
            (tmp / f"data/bids/{cid}.json").write_text(json.dumps(cp, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        (tmp / "data/bids.json").unlink()

        # 1. VERIFIED downgrade guard blocks VERIFIED -> UNVERIFIED
        with self.assertRaises(ValueError):
            patch_bids(
                root=tmp,
                patch_data={"items": [{
                    "controlNo": "900001",
                    "cityId": "kasukabe",
                    "category": "設計・調査・測量",
                    "openDate": "2026-12-10",
                    "title": "春日部市道路台帳更新業務委託",
                    "winner": "サンプル航測株式会社",
                    "amount": 22000000,
                    "amountBasis": "total",
                    "contractStatus": "UNKNOWN",
                    "directLinkStatus": "portal_only",
                    "verificationStatus": "UNVERIFIED",
                    "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
                }]},
            )

        # 2. Cross-channel merge: channel ② city HP PDF matches ①-channel 900001 by (cityId, openDate, amount, winner)
        #    and promotes officialUrl/directLinkStatus/sources without creating duplicate
        cross_patch = {
            "updatedAt": "2026-12-30",
            "reconciledAt": "2026-12-30",
            "items": [
                {
                    "controlNo": "市HP-20261210-01",
                    "cityId": "kasukabe",
                    "category": "設計・調査・測量",
                    "openDate": "2026-12-10",
                    "title": "春日部市道路台帳更新業務委託",
                    "winner": "（株）サンプル航測 支店",
                    "amount": 22000000,
                    "amountBasis": "total",
                    "contractStatus": "CONTRACT_AMOUNT_RECORDED",
                    "directLinkStatus": "direct_pdf_verified",
                    "directLinkReason": "春日部市公式HP入札結果PDFを確認済",
                    "verificationStatus": "VERIFIED",
                    "officialUrl": "https://www.city.kasukabe.lg.jp/material/files/test_900001.pdf",
                    "sources": [{
                        "kind": "city_hp",
                        "specificity": "direct",
                        "url": "https://www.city.kasukabe.lg.jp/material/files/test_900001.pdf",
                        "label": "春日部市公式PDF",
                    }],
                },
                {
                    "controlNo": "900999",
                    "cityId": "ageo",
                    "category": "設計・調査・測量",
                    "openDate": "2026-12-28",
                    "title": "上尾市GIS更新業務",
                    "office": "情報政策課",
                    "winner": "テストGIS株式会社",
                    "amount": 6000000,
                    "amountBasis": "total",
                    "contractStatus": "UNKNOWN",
                    "directLinkStatus": "portal_only",
                    "verificationStatus": "VERIFIED",
                    "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
                    "participants": [{"name": "テストGIS株式会社", "amount": 6000000, "status": "落札", "isWinner": True}],
                },
            ],
        }
        before_idx_txt = (tmp / "data/bids/index.json").read_text(encoding="utf-8")
        res_dry = patch_bids(root=tmp, patch_data=cross_patch, dry_run=True)
        self.assertTrue(res_dry["dryRun"])
        self.assertEqual(res_dry["crossChannelMerged"], 1)
        self.assertEqual(res_dry["added"], 1)
        self.assertEqual((tmp / "data/bids/index.json").read_text(encoding="utf-8"), before_idx_txt)

        res_apply = patch_bids(root=tmp, patch_data=cross_patch, dry_run=False)
        self.assertFalse(res_apply["dryRun"])
        self.assertTrue(res_apply["changed"])
        self.assertEqual(res_apply["crossChannelMerged"], 1)
        self.assertEqual(res_apply["added"], 1)
        self.assertIn("data/manifest.json", res_apply["writtenFiles"])

        merged_after = load_bids_merged(tmp)
        b900001 = next(b for b in merged_after["items"] if b["controlNo"] == "900001")
        self.assertEqual(b900001["directLinkStatus"], "direct_pdf_verified")
        self.assertEqual(b900001["officialUrl"], "https://www.city.kasukabe.lg.jp/material/files/test_900001.pdf")
        self.assertEqual(b900001["contractStatus"], "CONTRACT_AMOUNT_RECORDED")
        self.assertFalse(any(b["controlNo"] == "市HP-20261220-01" for b in merged_after["items"]))
        self.assertGreaterEqual(len(b900001["sources"]), 2)

        # 3. Idempotency: re-applying identical patch yields changed=False
        snap_idx = (tmp / "data/bids/index.json").read_text(encoding="utf-8")
        res_again = patch_bids(root=tmp, patch_data=cross_patch, dry_run=False)
        self.assertFalse(res_again["changed"])
        self.assertEqual(res_again["added"], 0)
        self.assertEqual(res_again["updated"], 0)
        self.assertEqual(res_again["crossChannelMerged"], 0)
        self.assertEqual((tmp / "data/bids/index.json").read_text(encoding="utf-8"), snap_idx)

        # 4. Manifest stays synced and validate passes
        sync_source_snapshots(root=tmp, write=True)
        errs, _, _ = validate(root=tmp)
        self.assertEqual(errs, [], errs)

    def test_a04_budgets_archives_cross_reference_and_per_city_updated_at(self):
        tmp = self._make_repo()
        bp = tmp / "data/budgets.json"
        bud = json.loads(bp.read_text(encoding="utf-8"))
        # Rollover kasukabe from FY2026 -> FY2027, archiving FY2026 items (referenced by kasukabe_road_ordered)
        old_kasukabe = dict(bud["items"][0])
        bud["updatedAt"] = "2027-02-15"
        bud["items"][0] = {
            "cityId": "kasukabe",
            "fiscalYear": "2027",
            "status": "VERIFIED",
            "budgetType": "当初予算",
            "title": "令和9年度当初予算テスト",
            "amount": "950億円",
            "updatedAt": "2027-02-15",
            "officialUrl": "https://www.city.kasukabe.lg.jp/budget/r9.html",
            "sources": [{"kind": "budget_book", "specificity": "list", "url": "https://www.city.kasukabe.lg.jp/budget/r9.html", "title": "R9予算"}],
            "items": [],
            "archives": [{
                "fiscalYear": "2026",
                "status": "VERIFIED",
                "budgetType": "当初予算",
                "title": old_kasukabe["title"],
                "amount": old_kasukabe["amount"],
                "updatedAt": "2026-12-29",
                "officialUrl": old_kasukabe["officialUrl"],
                "sources": old_kasukabe["sources"],
                "items": old_kasukabe["items"],
            }],
        }
        bud["items"][1]["updatedAt"] = "2026-12-29"
        bud["items"][1]["archives"] = []
        bp.write_text(json.dumps(bud, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        sync_manifest(root=tmp)
        sync_source_snapshots(root=tmp, write=True)

        # 1. validate_data passes bidirectional check via archives[]
        errs, warns, _ = validate(root=tmp)
        self.assertEqual(errs, [], errs)
        # Per-city updatedAt: kasukabe proposal warns, ageo proposal does NOT warn
        self.assertTrue(any("kasukabe_road_ordered" in w and "budgets/kasukabe" in w for w in warns), warns)
        self.assertFalse(any("ageo_urban_nurture" in w and "budgets" in w for w in warns), warns)

        # 2. analyze_impact sees archived items (0 false removed_items)
        before_dir = self._make_repo()
        rep = analyze_impact(load_impact_snapshot(before_dir), load_impact_snapshot(tmp), today="2027-02-15")
        self.assertEqual(rep["sourceChanges"]["budgets"]["removed_items"], 0)

        # 3. export_brief_md.mjs renders archive summary and archived linked item
        r_arch = run_brief_md_cli(root=tmp, generated_at="2027-02-15 10:00:00 +09:00")
        self.assertEqual(r_arch.returncode, 0, r_arch.stderr)
        md = r_arch.stdout
        self.assertIn("過年度予算アーカイブ（FY2026", md)
        self.assertIn("事業明細［FY2026アーカイブ］", md)

        # 4. Invalid archive (duplicate fiscalYear) fails validation
        bud["items"][0]["archives"].append(dict(bud["items"][0]["archives"][0]))
        bp.write_text(json.dumps(bud, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        errs_dup, _, _ = validate(root=tmp)
        self.assertTrue(any("duplicate fiscalYear" in e for e in errs_dup), errs_dup)

    def test_a07_holiday_window_2027_01_04_strict_pass_and_disable_option(self):
        # 1. Real repo simulation on 2027-01-04 must pass strict freshness
        rep_0104 = check_freshness(root=ROOT, today="2027-01-04")
        self.assertTrue(rep_0104["ok"], rep_0104["strictIssues"])
        self.assertTrue(rep_0104["holidayShiftEnabled"])

        # 2. Synthetic repo with 2027-01-03 nextCheckAt: passes with holiday shift, fails when disabled
        tmp = self._make_repo()
        led_p = tmp / "state/collection-ledger.json"
        led = json.loads(led_p.read_text(encoding="utf-8"))
        for c in led["cells"]:
            if c.get("nextCheckAt"):
                c["nextCheckAt"] = "2027-01-03"
        led_p.write_text(json.dumps(led, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        rep_shifted = check_freshness(root=tmp, today="2027-01-04", apply_holiday_shift=True)
        self.assertEqual(rep_shifted["ledger"]["overdueCells"], [])

        rep_disabled = check_freshness(root=tmp, today="2027-01-04", apply_holiday_shift=False)
        self.assertTrue(rep_disabled["ledger"]["overdueCells"])

        # Disabling via config/sources.json also disables holiday shift
        src_p = tmp / "config/sources.json"
        src = json.loads(src_p.read_text(encoding="utf-8"))
        src["freshnessHolidayWindows"] = [{
            "id": "year_end_new_year",
            "enabled": False,
            "monthDayStart": "12-29",
            "monthDayEnd": "01-03",
            "shiftDays": 5,
        }]
        src_p.write_text(json.dumps(src, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        rep_cfg_off = check_freshness(root=tmp, today="2027-01-04")
        self.assertFalse(rep_cfg_off["holidayShiftEnabled"])
        self.assertTrue(rep_cfg_off["ledger"]["overdueCells"])

        # 3. Indiscriminate bids.updatedAt / council.updatedAt per-proposal WARN is removed
        tmp2 = self._make_repo()
        bp = tmp2 / "data/bids.json"
        bids = json.loads(bp.read_text(encoding="utf-8"))
        bids["updatedAt"] = "2026-12-30"
        bids["reconciledAt"] = "2026-12-30"
        bp.write_text(json.dumps(bids, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        pp = tmp2 / "data/proposals.json"
        props = json.loads(pp.read_text(encoding="utf-8"))
        props["updatedAt"] = "2026-12-30"
        pp.write_text(json.dumps(props, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        sync_manifest(root=tmp2)
        errs2, warns2, _ = validate(root=tmp2)
        self.assertEqual(errs2, [])
        # Unrelated proposals with lastVerifiedAt=2026-12-29 must NOT get indiscriminate bids WARN
        self.assertFalse(any("ageo_urban_nurture" in w and "要再確認" in w for w in warns2), warns2)

        # reconciledAt > updatedAt emits a dedicated WARN
        bids["reconciledAt"] = "2026-12-31"
        bp.write_text(json.dumps(bids, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        _, warns3, _ = validate(root=tmp2)
        self.assertTrue(any("reconciledAt" in w and "updatedAt" in w for w in warns3), warns3)


class TestStage2AutoIngestFixes(unittest.TestCase):
    """Tests for Stage 2 Major fixes: A-05, A-06, A-08, A-09, A-10, A-11, A-12."""

    def _copy_repo(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        dst = pathlib.Path(td.name) / "repo"
        shutil.copytree(
            ROOT,
            dst,
            ignore=shutil.ignore_patterns(".git", "__pycache__", "*.pyc", ".cache"),
        )
        return dst

    def test_a05_unverified_bid_ref_blocked_and_ledger_counts(self):
        from bids_loader import load_bids_merged, split_bids_payload
        from app_meta import CITIES
        from build_ledger import build_ledger

        tmp = self._copy_repo()
        # Live ledger must accurately report unverified counts and not mark unverified cities complete
        led = build_ledger(root=tmp)
        bids_layer = led["layers"]["bids"]
        self.assertEqual(bids_layer["totalItems"], 844)
        self.assertEqual(bids_layer["verifiedCount"] + bids_layer["unverifiedCount"], 844)
        by_cid = {c["cityId"]: c for c in bids_layer["byCity"]}
        self.assertGreater(by_cid["kasukabe"]["unverifiedCount"], 0)
        self.assertEqual(by_cid["kasukabe"]["state"], "partial")
        self.assertGreater(by_cid["sayama"]["unverifiedCount"], 0)
        self.assertEqual(by_cid["sayama"]["state"], "partial")

        # Linking a proposal to an UNVERIFIED bid must be blocked by validate()
        bids_doc = load_bids_merged(tmp)
        unv_bid = next(b for b in bids_doc["items"] if b.get("verificationStatus") == "UNVERIFIED" and b.get("cityId") == "hidaka")
        props_path = tmp / "data/proposals.json"
        props = json.loads(props_path.read_text(encoding="utf-8"))
        target_prop = next(p for p in props["items"] if p.get("cityId") == "hidaka")
        target_prop["evidenceRefs"]["bids"].append(unv_bid["controlNo"])
        props_path.write_text(json.dumps(props, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        errs, _, _ = validate(root=tmp)
        self.assertTrue(any("UNVERIFIED" in e and unv_bid["controlNo"] in e for e in errs), errs)

        # Also validate ledger rejects complete when unverifiedCount > 0
        led_p = tmp / "state/collection-ledger.json"
        bad_led = json.loads(led_p.read_text(encoding="utf-8"))
        next(c for c in bad_led["layers"]["bids"]["byCity"] if c["cityId"] == "kasukabe")["state"] = "complete"
        led_p.write_text(json.dumps(bad_led, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        errs2, _, _ = validate(root=tmp)
        self.assertTrue(any("unverifiedCount" in e and "complete" in e for e in errs2), errs2)

    def test_a06_direct_source_portal_only_mismatch_rejected(self):
        from bids_loader import load_bids_merged, split_bids_payload
        from app_meta import CITIES

        tmp = self._copy_repo()
        bids_doc = load_bids_merged(tmp)
        # Live repo must have zero portal_only records with direct source
        mismatches = [
            b["controlNo"]
            for b in bids_doc["items"]
            if b.get("directLinkStatus") == "portal_only"
            and any(isinstance(s, dict) and s.get("specificity") == "direct" and s.get("url") for s in (b.get("sources") or []))
        ]
        self.assertEqual(mismatches, [])

        # Inject a mismatch and assert validate() catches it
        target = next(b for b in bids_doc["items"] if b.get("controlNo") == "380943")
        target["directLinkStatus"] = "portal_only"
        idx_p, city_ps = split_bids_payload(bids_doc, CITIES)
        (tmp / "data/bids/index.json").write_text(json.dumps(idx_p, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        for cid, cp in city_ps.items():
            (tmp / f"data/bids/{cid}.json").write_text(json.dumps(cp, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        errs, _, _ = validate(root=tmp)
        self.assertTrue(any("380943" in e and "portal_only" in e for e in errs), errs)

    def test_a08_amount_basis_winner_corp_participants_validation(self):
        from bids_loader import load_bids_merged, split_bids_payload
        from app_meta import CITIES

        tmp = self._copy_repo()
        bids_doc = load_bids_merged(tmp)
        b0 = bids_doc["items"][0]
        b1 = bids_doc["items"][1]
        b2 = bids_doc["items"][2]
        b3 = bids_doc["items"][3]

        b0["amountBasis"] = "total"
        b0["priceBasis"] = "税抜（単価/月額混在注意・契約総額未確認）"
        b1["winnerCorpNo"] = ""
        b2["participants"] = [{"name": "テスト商事", "amount": 1000, "isWinner": False}]
        b3["participantsIncomplete"] = "yes"

        idx_p, city_ps = split_bids_payload(bids_doc, CITIES)
        (tmp / "data/bids/index.json").write_text(json.dumps(idx_p, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        for cid, cp in city_ps.items():
            (tmp / f"data/bids/{cid}.json").write_text(json.dumps(cp, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

        errs, _, _ = validate(root=tmp)
        joined = "\n".join(errs)
        self.assertIn("amountBasis='total' contradicts priceBasis", joined)
        self.assertIn("winnerCorpNo", joined)
        self.assertIn("exactly 1 isWinner=true", joined)
        self.assertIn("participantsIncomplete must be boolean", joined)

    def test_a09_council_patch_url_archive_sources_merge_undated_and_wildcard(self):
        from patch_council_session import patch_council_session
        from build_ledger import build_ledger

        tmp = self._copy_repo()
        # Pick an existing 2026-12 provisional item with no sources
        det = json.loads((tmp / "data/council/sayama.json").read_text(encoding="utf-8"))
        idx_doc = json.loads((tmp / "data/council/index.json").read_text(encoding="utf-8"))
        idx_by_id = {it["id"]: it for it in idx_doc["items"]}
        prov_det = next(
            it for it in det["items"]
            if idx_by_id[it["id"]]["sessionKey"] == "2026-12" and idx_by_id[it["id"]]["status"] == "provisional"
        )
        pid = prov_det["id"]
        old_url = prov_det["officialUrl"]
        new_url = "https://sayama.gijiroku.com/voices/minuteview_test.html"

        # 1. Updating officialUrl auto-archives old question_notice URL & merges sources[]
        res = patch_council_session(
            root=tmp,
            city_id="sayama",
            session_key="2026-12",
            patch_data={
                "items": [{
                    "id": pid,
                    "status": "confirmed",
                    "answerSummary": "市として次年度以降の更新計画の中で検討を進める旨の答弁があった。",
                    "answererRole": "市長",
                    "officialUrl": new_url,
                    "sources": [{"kind": "minutes", "label": "会議録本文", "url": new_url}],
                }]
            },
            updated_at="2026-12-30",
        )
        self.assertTrue(res["changed"])
        det_after = json.loads((tmp / "data/council/sayama.json").read_text(encoding="utf-8"))
        upd = next(it for it in det_after["items"] if it["id"] == pid)
        urls = [s["url"] for s in upd.get("sources") or []]
        self.assertIn(new_url, urls)
        self.assertIn(old_url, urls)
        archived_old = next(s for s in upd["sources"] if s["url"] == old_url)
        self.assertEqual(archived_old["kind"], "question_notice")

        # 2. Wildcard priority order: sayama/2026-12 now has 1 confirmed + remaining unconfirmed -> partial!
        led = build_ledger(root=tmp)
        sayama_12 = next(c for c in led["cells"] if c["cityId"] == "sayama" and c["sessionKey"] == "2026-12")
        self.assertEqual(sayama_12["state"], "partial")

        # 3. Confirmed item with empty/'未確認' answerSummary is rejected
        with self.assertRaises(ValueError):
            patch_council_session(
                root=tmp,
                city_id="sayama",
                session_key="2026-12",
                patch_data={"items": [{"id": pid, "status": "confirmed", "answerSummary": "未確認"}]},
            )

        # 4. --require-id blocks omitting id
        with self.assertRaises(ValueError):
            patch_council_session(
                root=tmp,
                city_id="sayama",
                session_key="2026-12",
                require_id=True,
                patch_data={"session": "令和8年12月定例会", "items": [{"theme": "テスト新規", "status": "unknown", "officialUrl": "https://example.lg.jp/q.html"}]},
            )

        # 5. Undated duplicate guard blocks creating a new item with same theme as an existing undated item
        hk_det = json.loads((tmp / "data/council/hidaka.json").read_text(encoding="utf-8"))
        hk_idx = {it["id"]: it for it in idx_doc["items"] if it["cityId"] == "hidaka"}
        undated_id = next(it["id"] for it in hk_det["items"] if "_undated_" in it["id"])
        undated_idx = hk_idx[undated_id]
        with self.assertRaises(ValueError) as ctx:
            patch_council_session(
                root=tmp,
                city_id="hidaka",
                session_key=undated_idx["sessionKey"],
                patch_data={
                    "session": undated_idx["session"],
                    "items": [{
                        "meetingDate": "2026-12-10",
                        "theme": undated_idx["theme"],
                        "status": "provisional",
                        "officialUrl": "https://www.city.hidaka.lg.jp/test.html",
                    }],
                },
            )
        self.assertIn(undated_id, str(ctx.exception))

    def test_a10_budget_fallback_verification_and_pdf_text_status(self):
        from unittest import mock
        import verify_plan_pages as vpp

        # Fallback token extraction & page match
        nt, at = vpp._extract_budget_fallback_tokens(
            "春日部駅西口環境整備事業（市道1-22号線道路整備工事）",
            "+198,740千円（12月補正第6号）",
        )
        self.assertTrue(nt and "198740" in at)

        fake_pages = {1: "目次ページ", 2: "別事業 10000千円", 3: "春日部駅西口環境整備事業 198,740千円"}
        with mock.patch.object(vpp, "_get_pdf_page_count", return_value=3), \
             mock.patch.object(vpp, "_extract_pdf_page_text", side_effect=lambda _p, pn: fake_pages[pn]):
            target = {
                "layer": "budgets",
                "ownerId": "bud_test",
                "ref": "kasukabe:test",
                "pdfUrl": "https://example.lg.jp/b.pdf",
                "pdfPage": 3,
                "quote": None,
                "itemName": "春日部駅西口環境整備事業（市道1-22号線道路整備工事）",
                "itemAmount": "+198,740千円",
                "pdfTextStatus": "text",
            }
            r_ok = vpp.verify_single_target(target, pathlib.Path("/fake.pdf"))
            self.assertEqual(r_ok["status"], "ok_fallback_matched")

            target_shift = dict(target, pdfPage=2)
            r_shift = vpp.verify_single_target(target_shift, pathlib.Path("/fake.pdf"))
            self.assertEqual(r_shift["status"], "page_shifted")
            self.assertEqual(r_shift["foundOnPages"], [3])

        with mock.patch.object(vpp, "_get_pdf_page_count", return_value=2), \
             mock.patch.object(vpp, "_extract_pdf_page_text", return_value=""):
            r_img = vpp.verify_single_target(
                {**target, "pdfPage": 1, "pdfTextStatus": "image_pdf"},
                pathlib.Path("/fake.pdf"),
            )
            self.assertEqual(r_img["status"], "unverifiable_image_pdf")
            self.assertIn("image_pdf", r_img["detail"])

        # validate_data rejects invalid pdfTextStatus
        tmp = self._copy_repo()
        bp = tmp / "data/budgets.json"
        budgets = json.loads(bp.read_text(encoding="utf-8"))
        budgets["items"][0]["sources"][0]["pdfTextStatus"] = "bogus_status"
        bp.write_text(json.dumps(budgets, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        errs, _, _ = validate(root=tmp)
        self.assertTrue(any("pdfTextStatus" in e for e in errs), errs)

    def test_a11_build_ledger_check_flag(self):
        from build_ledger import main as ledger_main

        tmp = self._copy_repo()
        self.assertEqual(ledger_main(["--root", str(tmp), "--check"]), 0)

        led_p = tmp / "state/collection-ledger.json"
        raw = led_p.read_text(encoding="utf-8")
        led_p.write_text(raw + "\n", encoding="utf-8")
        before = led_p.read_text(encoding="utf-8")
        self.assertEqual(ledger_main(["--root", str(tmp), "--check"]), 1)
        # --check must be read-only
        self.assertEqual(led_p.read_text(encoding="utf-8"), before)

    def test_a12_app_meta_onboarding_and_md_region_digest(self):
        from build_app_meta import build_app_meta

        tmp = self._copy_repo()
        am_p = tmp / "config/app-meta.json"
        am = json.loads(am_p.read_text(encoding="utf-8"))
        am["cities"][0]["tier"] = "invalid_tier"
        am_p.write_text(json.dumps(am, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        build_app_meta(root=tmp)
        errs, _, _ = validate(root=tmp)
        self.assertTrue(any(".tier" in e for e in errs), errs)

        # Region & digest exports work on live data
        r_reg = run_brief_md_cli(root=ROOT, generated_at="FIXED", region="川越比企")
        self.assertEqual(r_reg.returncode, 0, r_reg.stderr)
        reg_md = r_reg.stdout
        self.assertIn("鶴ヶ島市", reg_md)
        self.assertIn("川島町", reg_md)
        self.assertNotIn("## 1. 春日部市", reg_md)
        r_dig = run_brief_md_cli(root=ROOT, generated_at="FIXED", digest=True)
        self.assertEqual(r_dig.returncode, 0, r_dig.stderr)
        dig_md = r_dig.stdout
        self.assertIn("急ぎ仮説ダイジェスト", dig_md)
        self.assertNotIn("### 直近の議会動向サマリ【事実】", dig_md)


class TestStage3AutoIngestFixes(unittest.TestCase):
    """Tests for Stage 3 Medium fixes: A-13, A-14, A-15, A-16."""

    def _copy_repo(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        dst = pathlib.Path(td.name) / "repo"
        shutil.copytree(
            ROOT,
            dst,
            ignore=shutil.ignore_patterns(".git", "__pycache__", "*.pyc", ".cache"),
        )
        return dst

    def test_a13_exceptions_schema_deleted_records_and_ledger_superseded(self):
        from bids_loader import load_bids_merged
        from build_ledger import build_ledger
        from patch_bids import patch_bids

        # Live repo must have 9 structured UNKNOWN exceptions and 1 separated deletedRecord
        live_bids = load_bids_merged(ROOT)
        self.assertEqual(len(live_bids["exceptions"]), 9)
        self.assertEqual(len(live_bids["deletedRecords"]), 1)
        for ex in live_bids["exceptions"]:
            self.assertEqual(ex["status"], "UNKNOWN")
            self.assertIn(ex["channel"], ("ebid", "city_hp"))
            self.assertTrue(ex.get("checkedAt"))
            self.assertTrue(ex.get("periodStart"))
            self.assertTrue(ex.get("periodEnd"))
        self.assertEqual(live_bids["deletedRecords"][0]["recordKey"], "設計・調査・測量|上尾市|384210")
        self.assertEqual(live_bids["deletedRecords"][0]["status"], "DELETED")

        tmp = self._copy_repo()
        # Inject DELETED inside exceptions[] and reversed period -> validate must reject
        idx_p = tmp / "data/bids/index.json"
        idx_doc = json.loads(idx_p.read_text(encoding="utf-8"))
        bad_doc = json.loads(json.dumps(idx_doc))
        bad_doc["exceptions"].append({
            "cityId": "ageo",
            "category": "物品",
            "status": "DELETED",
            "reason": "誤混入",
        })
        bad_doc["exceptions"][0]["periodStart"] = "2026-12-30"
        bad_doc["exceptions"][0]["periodEnd"] = "2026-12-01"
        idx_p.write_text(json.dumps(bad_doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        errs, _, _ = validate(root=tmp)
        joined = "\n".join(errs)
        self.assertIn("bids.deletedRecords[]", joined)
        self.assertIn("periodStart", joined)

        # Restore valid index and test patch_bids auto-resolving exception on new ebid item
        idx_p.write_text(json.dumps(idx_doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        res = patch_bids(
            root=tmp,
            patch_data={
                "items": [{
                    "recordKey": "物品|所沢市|999501",
                    "controlNo": "999501",
                    "cityId": "tokorozawa",
                    "category": "物品",
                    "openDate": "2027-01-12",
                    "title": "テスト新規物品案件",
                    "office": "契約課",
                    "winner": "テスト商事株式会社",
                    "winnerCorpNo": None,
                    "amount": 500000,
                    "amountBasis": "total",
                    "priceBasis": "税抜",
                    "contractStatus": "UNKNOWN",
                    "directLinkStatus": "portal_only",
                    "verificationStatus": "VERIFIED",
                    "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
                    "participants": [{"name": "テスト商事株式会社", "amount": 500000, "isWinner": True}],
                }]
            },
            updated_at="2027-01-12",
            channel="ebid",
        )
        self.assertEqual(res["added"], 1)
        self.assertTrue(
            any(e["cityId"] == "tokorozawa" and e["category"] == "物品" for e in res["resolvedExceptions"]),
            res,
        )
        after_idx = json.loads(idx_p.read_text(encoding="utf-8"))
        self.assertFalse(
            any(e["cityId"] == "tokorozawa" and e["category"] == "物品" for e in after_idx["exceptions"])
        )

        # Test ledger supersededExceptionCount when item with openDate > periodEnd exists even if exception retained
        raw_doc = json.loads(json.dumps(idx_doc))
        raw_doc["items"].append({
            "recordKey": "物品|所沢市|999502",
            "controlNo": "999502",
            "cityId": "tokorozawa",
            "category": "物品",
            "openDate": "2027-01-15",
            "title": "後続期間テスト",
            "office": "契約課",
            "winner": "テスト商事",
            "winnerCorpNo": None,
            "amount": 100000,
            "amountBasis": "total",
            "priceBasis": "税抜",
            "contractStatus": "UNKNOWN",
            "directLinkStatus": "portal_only",
            "verificationStatus": "VERIFIED",
            "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
        })
        idx_p.write_text(json.dumps(raw_doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        led = build_ledger(root=tmp)
        tok = next(c for c in led["layers"]["bids"]["byCity"] if c["cityId"] == "tokorozawa")
        self.assertEqual(tok["unknownExceptionCount"], 0)
        self.assertEqual(tok["supersededExceptionCount"], 1)

    def test_a14_record_key_unification_and_shared_control_no(self):
        from bids_loader import build_bid_lookup, load_bids_merged, resolve_bid_ref
        from build_ledger import build_ledger
        from check_freshness import check_freshness
        from patch_bids import patch_bids
        from sync_manifest import sync_manifest
        from sync_source_snapshots import load_snapshot_for_root, sync_source_snapshots

        # Live proposals.json: all 52 evidenceRefs.bids must be exact recordKeys
        live_bids = load_bids_merged(ROOT)
        by_rkey, by_cno_list = build_bid_lookup(live_bids["items"])
        props = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))
        all_refs = [r for p in props["items"] for r in p["evidenceRefs"]["bids"]]
        self.assertEqual(len(all_refs), 52)
        for r in all_refs:
            self.assertIn(r, by_rkey, f"non-recordKey ref remaining: {r}")

        # Cross-city & cross-category identical controlNo must coexist cleanly across all scripts
        tmp = self._copy_repo()
        shared_cno = "777001"
        r_add = patch_bids(
            root=tmp,
            patch_data={
                "items": [
                    {
                        "recordKey": f"設計・調査・測量|上尾市|{shared_cno}",
                        "controlNo": shared_cno,
                        "cityId": "ageo",
                        "category": "設計・調査・測量",
                        "openDate": "2026-12-20",
                        "title": "上尾市共有番号テスト案件A",
                        "office": "道路課",
                        "winner": "テストA株式会社",
                        "winnerCorpNo": None,
                        "amount": 1000000,
                        "amountBasis": "total",
                        "priceBasis": "税抜",
                        "contractStatus": "UNKNOWN",
                        "directLinkStatus": "portal_only",
                        "verificationStatus": "VERIFIED",
                        "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
                        "participants": [{"name": "テストA株式会社", "amount": 1000000, "isWinner": True}],
                    },
                    {
                        "recordKey": f"物品|上尾市|{shared_cno}",
                        "controlNo": shared_cno,
                        "cityId": "ageo",
                        "category": "物品",
                        "openDate": "2026-12-21",
                        "title": "上尾市共有番号テスト案件B",
                        "office": "情報課",
                        "winner": "テストB株式会社",
                        "winnerCorpNo": None,
                        "amount": 2000000,
                        "amountBasis": "total",
                        "priceBasis": "税抜",
                        "contractStatus": "UNKNOWN",
                        "directLinkStatus": "portal_only",
                        "verificationStatus": "VERIFIED",
                        "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
                        "participants": [{"name": "テストB株式会社", "amount": 2000000, "isWinner": True}],
                    },
                    {
                        "recordKey": f"設計・調査・測量|春日部市|{shared_cno}",
                        "controlNo": shared_cno,
                        "cityId": "kasukabe",
                        "category": "設計・調査・測量",
                        "openDate": "2026-12-22",
                        "title": "春日部市共有番号テスト案件C",
                        "office": "道路課",
                        "winner": "テストC株式会社",
                        "winnerCorpNo": None,
                        "amount": 3000000,
                        "amountBasis": "total",
                        "priceBasis": "税抜",
                        "contractStatus": "UNKNOWN",
                        "directLinkStatus": "portal_only",
                        "verificationStatus": "VERIFIED",
                        "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
                        "participants": [{"name": "テストC株式会社", "amount": 3000000, "isWinner": True}],
                    },
                ]
            },
            updated_at="2026-12-30",
        )
        self.assertEqual(r_add["added"], 3)

        # Ambiguous controlNo in same city (ageo has 2 categories with 777001) must fail validate
        p_path = tmp / "data/proposals.json"
        p_doc = json.loads(p_path.read_text(encoding="utf-8"))
        ageo_prop = next(p for p in p_doc["items"] if p["cityId"] == "ageo")
        ageo_prop["evidenceRefs"]["bids"].append(shared_cno)
        p_path.write_text(json.dumps(p_doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        errs_amb, _, _ = validate(root=tmp)
        self.assertTrue(any("matches multiple bids; use recordKey" in e for e in errs_amb), errs_amb)

        # Using explicit recordKey validates cleanly across validate, snapshots, freshness, ledger, MD
        ageo_prop["evidenceRefs"]["bids"][-1] = f"物品|上尾市|{shared_cno}"
        p_path.write_text(json.dumps(p_doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        sync_manifest(root=tmp)
        sync_source_snapshots(root=tmp, write=True)
        led = build_ledger(root=tmp)
        (tmp / "state/collection-ledger.json").write_text(json.dumps(led, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        errs_ok, _, _ = validate(root=tmp)
        self.assertEqual(errs_ok, [])
        fr = check_freshness(root=tmp, today="2026-12-30")
        self.assertTrue(fr["ok"])
        r_ageo = run_brief_md_cli(root=tmp, city="ageo", generated_at="FIXED")
        self.assertEqual(r_ageo.returncode, 0, r_ageo.stderr)
        md = r_ageo.stdout
        self.assertIn("上尾市共有番号テスト案件B", md)
        self.assertNotIn("春日部市共有番号テスト案件C", md)

        # analyze_impact keys modified bid by recordKey without colliding
        snap_before = load_snapshot_for_root(tmp)
        patch_bids(
            root=tmp,
            patch_data={
                "items": [{
                    "recordKey": f"物品|上尾市|{shared_cno}",
                    "controlNo": shared_cno,
                    "cityId": "ageo",
                    "category": "物品",
                    "title": "上尾市共有番号テスト案件B（訂正）",
                }]
            },
            updated_at="2026-12-30",
        )
        snap_after = load_snapshot_for_root(tmp)
        imp = analyze_impact(snap_before, snap_after, today="2026-12-30")
        self.assertTrue(any(d["sourceId"] == f"物品|上尾市|{shared_cno}" for d in imp["directImpacts"]))

        # Verify resolve_bid_ref handles city-disambiguated unique hit
        t_rkey, t_cno = build_bid_lookup(load_bids_merged(tmp)["items"])
        self.assertEqual(
            resolve_bid_ref(shared_cno, t_rkey, t_cno, city_id="kasukabe")["title"],
            "春日部市共有番号テスト案件C",
        )

    def test_a15_gitignore_and_stray_file_detection(self):
        gi_text = (ROOT / ".gitignore").read_text(encoding="utf-8")
        self.assertIn("antigravity-*-report.txt", gi_text)
        self.assertIn(".cache/", gi_text)

        # Unignored stray report file fails validate()
        tmp = self._copy_repo()
        stray = tmp / "antigravity-temp.txt"
        stray.write_text("stray", encoding="utf-8")
        errs, _, _ = validate(root=tmp)
        self.assertTrue(any("unignored stray work report" in e for e in errs), errs)

        # --strict-worktree flags gitignored report file and .cache/
        stray.unlink()
        (tmp / "antigravity-dummy-report.txt").write_text("report", encoding="utf-8")
        (tmp / ".cache").mkdir()
        errs_strict, _, _ = validate(root=tmp, strict_worktree=True)
        joined_strict = "\n".join(errs_strict)
        self.assertIn("antigravity-dummy-report.txt", joined_strict)
        self.assertIn(".cache/", joined_strict)

        # Missing .gitignore rule fails validate()
        (tmp / ".gitignore").write_text("__pycache__/\n*.pyc\n", encoding="utf-8")
        errs_gi, _, _ = validate(root=tmp)
        joined_gi = "\n".join(errs_gi)
        self.assertIn("antigravity-*-report.txt", joined_gi)
        self.assertIn(".cache/", joined_gi)

        # Git-tracked stray file fails validate()
        (tmp / ".gitignore").write_text("__pycache__/\n*.pyc\n.cache/\nantigravity-*-report.txt\n", encoding="utf-8")
        subprocess.run(["git", "init", "-q"], cwd=tmp, check=True)
        subprocess.run(["git", "add", "-f", "antigravity-dummy-report.txt"], cwd=tmp, check=True)
        errs_git, _, _ = validate(root=tmp)
        self.assertTrue(any("git-tracked: antigravity-dummy-report.txt" in e for e in errs_git), errs_git)

    def test_a16_manifest_offline_cache_sizes_and_staged_sync(self):
        from patch_bids import patch_bids
        from patch_council_session import patch_council_session
        from sync_manifest import sync_manifest

        man = json.loads((ROOT / "data/manifest.json").read_text(encoding="utf-8"))
        oc = man.get("offlineCache")
        self.assertIsInstance(oc, dict)
        self.assertGreater(oc["initialDataBytes"], 0)
        self.assertGreater(oc["offlineSaveBytes"], 0)
        self.assertEqual(oc["totalDataBytes"], oc["initialDataBytes"] + oc["offlineSaveBytes"])

        # After patch_bids and patch_council_session, manifest offlineCache stays in sync automatically
        tmp = self._copy_repo()
        patch_bids(
            root=tmp,
            patch_data={
                "items": [{
                    "recordKey": "物品|春日部市|999601",
                    "controlNo": "999601",
                    "cityId": "kasukabe",
                    "category": "物品",
                    "openDate": "2026-12-29",
                    "title": "マニフェスト容量同期テスト",
                    "office": "契約課",
                    "winner": "テスト株式会社",
                    "winnerCorpNo": None,
                    "amount": 123000,
                    "amountBasis": "total",
                    "priceBasis": "税抜",
                    "contractStatus": "UNKNOWN",
                    "directLinkStatus": "portal_only",
                    "verificationStatus": "VERIFIED",
                    "officialUrl": "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
                    "participants": [{"name": "テスト株式会社", "amount": 123000, "isWinner": True}],
                }]
            },
            updated_at="2026-12-30",
        )
        self.assertFalse(sync_manifest(root=tmp, check_only=True)["changed"])

        k_idx = json.loads((tmp / "data/council/index.json").read_text(encoding="utf-8"))
        k_item = next(it for it in k_idx["items"] if it["cityId"] == "kasukabe")
        patch_council_session(
            root=tmp,
            city_id="kasukabe",
            session_key=k_item["sessionKey"],
            patch_data={
                "items": [{
                    "id": k_item["id"],
                    "answerSummary": "同期テスト用の更新答弁要約です。",
                }]
            },
            updated_at="2026-12-30",
        )
        self.assertFalse(sync_manifest(root=tmp, check_only=True)["changed"])


class TestStage4MinorDebtAndPermissions(unittest.TestCase):
    """Stage 4 regression tests for A-18 (atomic_io permissions) and A-17 (snapshot_io + wording/docs)."""

    def test_a18_atomic_write_permissions_new_and_existing(self):
        import os
        import stat
        from atomic_io import DEFAULT_FILE_MODE, StagingBatch, atomic_write_json, atomic_write_text

        self.assertEqual(DEFAULT_FILE_MODE, 0o644)
        with tempfile.TemporaryDirectory(prefix="publiceye_a18_") as td:
            tmp = pathlib.Path(td)

            # 1. New text file gets 0o644 (not NamedTemporaryFile's 0o600)
            new_txt = tmp / "new.txt"
            atomic_write_text(new_txt, "hello\n")
            self.assertEqual(stat.S_IMODE(new_txt.stat().st_mode), 0o644)
            self.assertEqual(new_txt.read_text(encoding="utf-8"), "hello\n")

            # 2. New JSON file gets 0o644
            new_json = tmp / "new.json"
            atomic_write_json(new_json, {"ok": True})
            self.assertEqual(stat.S_IMODE(new_json.stat().st_mode), 0o644)

            # 3. Existing file inherits its permission bits (0o640 and 0o755)
            existing_640 = tmp / "keep640.txt"
            existing_640.write_text("before\n", encoding="utf-8")
            os.chmod(existing_640, 0o640)
            atomic_write_text(existing_640, "after\n")
            self.assertEqual(stat.S_IMODE(existing_640.stat().st_mode), 0o640)
            self.assertEqual(existing_640.read_text(encoding="utf-8"), "after\n")

            existing_755 = tmp / "keep755.sh"
            existing_755.write_text("#!/bin/sh\n", encoding="utf-8")
            os.chmod(existing_755, 0o755)
            atomic_write_text(existing_755, "#!/bin/sh\necho ok\n")
            self.assertEqual(stat.S_IMODE(existing_755.stat().st_mode), 0o755)

            # 4. Explicit mode overrides inheritance
            atomic_write_text(existing_640, "explicit\n", mode=0o600)
            self.assertEqual(stat.S_IMODE(existing_640.stat().st_mode), 0o600)

            # 5. StagingBatch.commit() sets 0o644 for new files and preserves existing mode
            staged_existing = tmp / "staged_keep640.json"
            staged_existing.write_text("{}\n", encoding="utf-8")
            os.chmod(staged_existing, 0o640)
            with StagingBatch(tmp) as batch:
                batch.stage_json("staged_new.json", {"a": 1})
                batch.stage_json("staged_keep640.json", {"a": 2})
                batch.commit()
            self.assertEqual(stat.S_IMODE((tmp / "staged_new.json").stat().st_mode), 0o644)
            self.assertEqual(stat.S_IMODE(staged_existing.stat().st_mode), 0o640)
            self.assertEqual(list(tmp.glob(".*.tmp")), [])

    def test_a17_snapshot_io_shared_helpers_and_parity(self):
        import analyze_impact
        import diff_report
        import snapshot_io
        import sync_source_snapshots

        sample = {"b": 2, "a": [1, "日本語"]}
        self.assertEqual(len(snapshot_io.canon_hash(sample)), 12)
        self.assertEqual(analyze_impact._canon_hash(sample), snapshot_io.canon_hash(sample, 12))
        self.assertEqual(diff_report._canon_hash(sample), snapshot_io.canon_hash(sample, 12))
        self.assertEqual(sync_source_snapshots.canon_hash_8(sample), snapshot_io.canon_hash(sample, 8))
        self.assertIsNone(snapshot_io.read_json_if_exists(ROOT / "data" / "__nonexistent__.json"))

        ai_snap = analyze_impact.load_snapshot_from_dir(ROOT)
        dr_snap = diff_report.load_snapshot_from_dir(ROOT)
        ss_snap = sync_source_snapshots.load_snapshot_for_root(ROOT)

        self.assertEqual(len(ai_snap["bids"]["items"]), 844)
        self.assertEqual(len(dr_snap["bids"]["items"]), 844)
        self.assertEqual(len(ss_snap["bids"]["items"]), 844)
        self.assertEqual(sorted(ai_snap["council_details"].keys()), sorted(dr_snap["council_details"].keys()))
        self.assertEqual(sorted(ai_snap["council_details"].keys()), sorted(ss_snap["council_details"].keys()))
        self.assertEqual(len(ai_snap["council_details"]), 9)

        # Git ref loading via shared snapshot_io remains functional
        head_snap = diff_report.load_snapshot_from_git("HEAD", ROOT)
        self.assertIsInstance(head_snap.get("bids"), dict)
        self.assertIsInstance(head_snap.get("council_details"), dict)
        self.assertEqual(len(head_snap["council_details"]), 9)

    def test_a17_no_stale_seasonal_or_old_count_wording(self):
        for rel in ("index.html", "assets/app-data.js", "assets/app-notes.js", "assets/app.js", "assets/app-shared.js", "assets/app-export.js", "scripts/export_brief_md.mjs"):
            text = (ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn("12月会期", text, f"{rel} must not contain hardcoded '12月会期'")

        for rel in ("README.md", "docs/runbook-bids.md", "docs/runbook-council.md", "docs/runbook-proposals.md"):
            text = (ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn("全18件", text, f"{rel} must not contain stale '全18件'")

        readme_text = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn("├── bids/", readme_text)
        self.assertNotIn("bids.json", readme_text)
        self.assertIn("patch_bids.py", readme_text)
        self.assertIn("snapshot_io.py", readme_text)

        bids_rb = (ROOT / "docs/runbook-bids.md").read_text(encoding="utf-8")
        self.assertNotIn("data/bids.json", bids_rb)
        self.assertIn("patch_bids.py", bids_rb)

    def test_activity_page_structure_holiday_parity_and_sw_version(self):
        """Verify #activity markup, 5-tab invariant, no horizontal-scroll table, sw.js v3-33, plan sections parity, and check_freshness holiday parity."""
        index_html = (ROOT / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="view-activity"', index_html)
        self.assertIn('id="btn-maint-to-activity"', index_html)
        self.assertIn('href="#activity"', index_html)
        self.assertIn('id="btn-activity-back"', index_html)
        self.assertIn('data-activity-sort="priority"', index_html)
        self.assertIn('data-activity-sort="oldest"', index_html)
        self.assertIn('data-activity-sort="city"', index_html)
        # Ensure #view-activity does not use horizontal-scroll data-table
        act_start = index_html.index('id="view-activity"')
        act_end = index_html.index("</section>", act_start)
        act_section = index_html[act_start:act_end]
        self.assertNotIn("table-scroll", act_section)
        self.assertNotIn("data-table", act_section)

        # Verify sw.js VERSION is bumped to v3-39 and collection-ledger.json is not precached
        from check_pwa_cache import parse_sw
        sw_info = parse_sw(ROOT / "sw.js")
        self.assertEqual(sw_info["version"], "v3-39")
        self.assertNotIn("./state/collection-ledger.json", sw_info["data"])

        # Verify plan section parity between assets/app-data.js ACTIVITY_PLAN_SECTIONS and scripts/check_freshness.py PLAN_CHECK_SECTIONS
        import re
        from check_freshness import (
            PLAN_CHECK_SECTIONS,
            holiday_shift_days_for_interval,
            load_holiday_windows,
            shift_date_if_in_holiday_window,
        )
        app_data_js = (ROOT / "assets/app-data.js").read_text(encoding="utf-8")
        m_plan_sec = re.search(r"const ACTIVITY_PLAN_SECTIONS\s*=\s*(\[[^\]]+\])", app_data_js)
        self.assertIsNotNone(m_plan_sec, "ACTIVITY_PLAN_SECTIONS must be defined in assets/app-data.js")
        js_plan_sections = tuple(json.loads(m_plan_sec.group(1)))
        self.assertEqual(js_plan_sections, PLAN_CHECK_SECTIONS)

        # Verify holiday shift parity between scripts/check_freshness.py and assets/app.js
        import datetime
        hw = load_holiday_windows(root=ROOT)
        self.assertEqual(
            holiday_shift_days_for_interval(
                datetime.date(2026, 12, 30), datetime.date(2027, 1, 13), hw
            ),
            5,
        )
        self.assertEqual(
            holiday_shift_days_for_interval(
                datetime.date(2026, 6, 1), datetime.date(2026, 6, 15), hw
            ),
            0,
        )
        self.assertEqual(
            shift_date_if_in_holiday_window(datetime.date(2027, 1, 3), hw),
            datetime.date(2027, 1, 8),
        )

    def test_stage2_app_meta_prefecture_municipality_branch_validation(self):
        """Stage 2: validate prefectureCode (2 digits), municipalityCode (6 digits & prefix match), branchCode (null|str)."""
        from build_app_meta import build_app_meta

        # Live config/app-meta.json has all 9 cities with valid Saitama codes and branchCode=None
        live_meta = json.loads((ROOT / "config/app-meta.json").read_text(encoding="utf-8"))
        self.assertEqual(len(live_meta["cities"]), 9)
        expected_codes = {
            "kasukabe": "112143",
            "ageo": "112194",
            "iruma": "112259",
            "tokorozawa": "112089",
            "hanno": "112097",
            "sayama": "112151",
            "tsurugashima": "112411",
            "hidaka": "112429",
            "kawajima": "113468",
        }
        for c in live_meta["cities"]:
            self.assertEqual(c["prefectureCode"], "11")
            self.assertEqual(c["prefectureName"], "埼玉県")
            self.assertEqual(c["municipalityCode"], expected_codes[c["cityId"]])
            self.assertIsNone(c["branchCode"])

        # Negative validation checks on isolated copy
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        tmp = pathlib.Path(td.name) / "repo"
        shutil.copytree(ROOT, tmp, ignore=shutil.ignore_patterns(".git", "__pycache__", "*.pyc", ".cache"))
        am_p = tmp / "config/app-meta.json"

        # 1) invalid prefectureCode
        am = json.loads(am_p.read_text(encoding="utf-8"))
        am["cities"][0]["prefectureCode"] = "111"
        am_p.write_text(json.dumps(am, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        build_app_meta(root=tmp)
        errs, _, _ = validate(root=tmp)
        self.assertTrue(any(".prefectureCode" in e for e in errs), errs)

        # 2) municipalityCode prefix mismatch
        am = json.loads((ROOT / "config/app-meta.json").read_text(encoding="utf-8"))
        am["cities"][0]["municipalityCode"] = "132143"
        am_p.write_text(json.dumps(am, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        build_app_meta(root=tmp)
        errs, _, _ = validate(root=tmp)
        self.assertTrue(any(".municipalityCode" in e and "prefix" in e for e in errs), errs)

        # 3) invalid branchCode (non-null non-string)
        am = json.loads((ROOT / "config/app-meta.json").read_text(encoding="utf-8"))
        am["cities"][0]["branchCode"] = 123
        am_p.write_text(json.dumps(am, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        build_app_meta(root=tmp)
        errs, _, _ = validate(root=tmp)
        self.assertTrue(any(".branchCode" in e for e in errs), errs)

        # 4) valid string branchCode is accepted
        am = json.loads((ROOT / "config/app-meta.json").read_text(encoding="utf-8"))
        am["cities"][0]["branchCode"] = "BRANCH-01"
        am_p.write_text(json.dumps(am, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        build_app_meta(root=tmp)
        errs, _, _ = validate(root=tmp)
        self.assertFalse(any(".branchCode" in e for e in errs), errs)


if __name__ == "__main__":
    unittest.main()
