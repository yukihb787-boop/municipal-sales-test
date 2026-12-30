#!/usr/bin/env python3
"""Check freshness across all 5 data layers, collection ledger, review queue,
product keywords ledger, and scheduled events.

Usage:
    python3 scripts/check_freshness.py [--root <repo>] [--today YYYY-MM-DD]
        [--format text|json] [--strict]

Without --strict this only reports (exit 0); with --strict overdue layers,
overdue ledger cells, fetch errors, stale plan sections, stale proposals,
open orderedRisk queue items, or overdue scheduled events exit 1.
"""
import argparse
import collections
import datetime
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from bids_loader import build_bid_lookup, load_bids_index_only, resolve_bid_ref  # noqa: E402

DEFAULT_PK_CADENCE_DAYS = 183
PLAN_CHECK_SECTIONS = ("comprehensivePlan", "dxPlan", "mayorPolicy")
DEFAULT_HOLIDAY_WINDOWS = (
    {
        "id": "year_end_new_year",
        "enabled": True,
        "monthDayStart": "12-29",
        "monthDayEnd": "01-03",
        "shiftDays": 5,
        "note": "年末年始閉庁期間（12/29〜1/3）の5日分を鮮度期限から後ろ倒し（設定で無効化可）",
    },
)


def _read_json_optional(path):
    p = pathlib.Path(path)
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def _parse_date(val):
    if not isinstance(val, str) or len(val) < 10:
        return None
    try:
        return datetime.date.fromisoformat(val[:10])
    except ValueError:
        return None


def _parse_month_day(md_str):
    if not isinstance(md_str, str) or len(md_str) != 5 or md_str[2] != "-":
        return None
    try:
        m = int(md_str[:2])
        d = int(md_str[3:5])
        datetime.date(2024, m, d)
        return m, d
    except ValueError:
        return None


def load_holiday_windows(sources_cfg=None, root=None, apply_holiday_shift=True):
    """Load enabled freshness holiday windows from config/sources.json (or permanent default).

    Can be disabled via ``apply_holiday_shift=False``, ``holidayShiftEnabled: false``,
    ``freshnessHolidayWindows: []``, or per-window ``enabled: false``.
    """
    if not apply_holiday_shift:
        return []
    cfg = sources_cfg
    if cfg is None and root is not None:
        cfg = _read_json_optional(pathlib.Path(root) / "config" / "sources.json") or {}
    if isinstance(cfg, dict):
        if cfg.get("holidayShiftEnabled") is False:
            return []
        if "freshnessHolidayWindows" in cfg:
            raw = cfg.get("freshnessHolidayWindows")
            if not isinstance(raw, list):
                return []
            out = []
            for w in raw:
                if not isinstance(w, dict):
                    continue
                if w.get("enabled", True) is False:
                    continue
                sd = w.get("shiftDays", 0)
                if isinstance(sd, bool) or not isinstance(sd, int) or sd <= 0:
                    continue
                out.append(w)
            return out
    return [dict(w) for w in DEFAULT_HOLIDAY_WINDOWS]


def _iter_holiday_spans(window, year_min, year_max):
    md_s = _parse_month_day(window.get("monthDayStart"))
    md_e = _parse_month_day(window.get("monthDayEnd"))
    if not md_s or not md_e:
        return
    sm, sd = md_s
    em, ed = md_e
    if (sm, sd) <= (em, ed):
        for y in range(year_min, year_max + 1):
            yield datetime.date(y, sm, sd), datetime.date(y, em, ed)
    else:
        for y in range(year_min - 1, year_max + 1):
            yield datetime.date(y, sm, sd), datetime.date(y + 1, em, ed)


def holiday_shift_days_for_interval(start_date, raw_due_date, holiday_windows):
    """Return total shiftDays for holiday windows overlapping (start_date, raw_due_date]."""
    if not holiday_windows or start_date is None or raw_due_date is None or raw_due_date <= start_date:
        return 0
    interval_start = start_date + datetime.timedelta(days=1)
    total_shift = 0
    for w in holiday_windows:
        if not isinstance(w, dict) or w.get("enabled", True) is False:
            continue
        sd = w.get("shiftDays", 0)
        if isinstance(sd, bool) or not isinstance(sd, int) or sd <= 0:
            continue
        for ws, we in _iter_holiday_spans(w, interval_start.year, raw_due_date.year):
            if max(interval_start, ws) <= min(raw_due_date, we):
                total_shift += sd
    return total_shift


def shift_date_if_in_holiday_window(target_date, holiday_windows):
    """If ``target_date`` falls inside an enabled holiday window, shift it forward by shiftDays."""
    if not holiday_windows or target_date is None:
        return target_date
    for w in holiday_windows:
        if not isinstance(w, dict) or w.get("enabled", True) is False:
            continue
        sd = w.get("shiftDays", 0)
        if isinstance(sd, bool) or not isinstance(sd, int) or sd <= 0:
            continue
        for ws, we in _iter_holiday_spans(w, target_date.year, target_date.year):
            if ws <= target_date <= we:
                return target_date + datetime.timedelta(days=sd)
    return target_date


def check_freshness(root=ROOT, today=None, apply_holiday_shift=True):
    root = pathlib.Path(root)
    if isinstance(today, datetime.date):
        today_date = today
    elif isinstance(today, str) and today:
        today_date = datetime.date.fromisoformat(today)
    else:
        today_date = datetime.date.today()
    today_str = today_date.isoformat()

    sources = _read_json_optional(root / "config" / "sources.json") or {}
    manifest = _read_json_optional(root / "data" / "manifest.json") or {}
    layers_cfg = sources.get("layers") if isinstance(sources.get("layers"), dict) else {}
    manifest_layers = manifest.get("layers") if isinstance(manifest.get("layers"), dict) else {}
    holiday_windows = load_holiday_windows(sources_cfg=sources, apply_holiday_shift=apply_holiday_shift)

    # 1. Layer-level cadence checks (with holiday shift)
    layer_reports = {}
    overdue_layers = []
    for name, layer in manifest_layers.items():
        cadence = (layers_cfg.get(name) or {}).get("cadenceDays")
        updated = layer.get("updatedAt")
        upd_date = _parse_date(updated)
        if not cadence or not upd_date:
            layer_reports[name] = {
                "updatedAt": updated,
                "ageDays": None,
                "cadenceDays": cadence,
                "holidayShiftDays": 0,
                "effectiveCadenceDays": cadence,
                "state": "unknown",
            }
            continue
        age = (today_date - upd_date).days
        raw_due = upd_date + datetime.timedelta(days=cadence)
        shift_days = holiday_shift_days_for_interval(upd_date, raw_due, holiday_windows)
        eff_cadence = cadence + shift_days
        is_overdue = age > eff_cadence
        if is_overdue:
            overdue_layers.append(name)
        layer_reports[name] = {
            "updatedAt": updated,
            "ageDays": age,
            "cadenceDays": cadence,
            "holidayShiftDays": shift_days,
            "effectiveCadenceDays": eff_cadence,
            "state": "OVERDUE" if is_overdue else "ok",
        }

    # 2. Council collection ledger checks (fetch_error & overdue nextCheckAt)
    ledger = _read_json_optional(root / "state" / "collection-ledger.json")
    fetch_error_cells = []
    overdue_ledger_cells = []
    if isinstance(ledger, dict):
        for cell in ledger.get("cells") or []:
            if not isinstance(cell, dict):
                continue
            cell_id = f"{cell.get('cityId')}/{cell.get('sessionKey')}"
            if cell.get("state") == "fetch_error":
                fetch_error_cells.append({
                    "cell": cell_id,
                    "message": (cell.get("fetchError") or {}).get("message") if isinstance(cell.get("fetchError"), dict) else None,
                })
            nc = _parse_date(cell.get("nextCheckAt"))
            eff_nc = shift_date_if_in_holiday_window(nc, holiday_windows) if nc else None
            if eff_nc and eff_nc < today_date:
                overdue_ledger_cells.append({
                    "cell": cell_id,
                    "state": cell.get("state"),
                    "nextCheckAt": cell.get("nextCheckAt"),
                    "effectiveNextCheckAt": eff_nc.isoformat(),
                })

    # 3. Plans per-city section freshness
    plans_data = _read_json_optional(root / "data" / "plans.json")
    plans_cadence = (layers_cfg.get("plans") or {}).get("cadenceDays") or 183
    stale_plan_sections = []
    plans_by_city = {}
    if isinstance(plans_data, dict):
        for p in plans_data.get("items") or []:
            if not isinstance(p, dict) or not p.get("cityId"):
                continue
            cid = p["cityId"]
            plans_by_city[cid] = p
            for skey in PLAN_CHECK_SECTIONS:
                sec = p.get(skey)
                if not isinstance(sec, dict):
                    continue
                ret = sec.get("retrievedAt")
                rdate = _parse_date(ret)
                eff_plans_cadence = plans_cadence
                if rdate is not None:
                    eff_plans_cadence += holiday_shift_days_for_interval(
                        rdate, rdate + datetime.timedelta(days=plans_cadence), holiday_windows
                    )
                if rdate is None or (today_date - rdate).days > eff_plans_cadence:
                    age = (today_date - rdate).days if rdate else None
                    stale_plan_sections.append({
                        "ref": f"{cid}:{skey}",
                        "retrievedAt": ret,
                        "ageDays": age,
                        "cadenceDays": plans_cadence,
                        "effectiveCadenceDays": eff_plans_cadence,
                    })

    # 4. Budgets status overview & per-city updatedAt map
    budgets_data = _read_json_optional(root / "data" / "budgets.json")
    budget_status_counts = {}
    budgets_by_city = {}
    if isinstance(budgets_data, dict):
        for b in budgets_data.get("items") or []:
            if isinstance(b, dict) and b.get("cityId"):
                budgets_by_city[b["cityId"]] = b
        budget_status_counts = dict(sorted(collections.Counter(
            b.get("status") or "UNKNOWN"
            for b in (budgets_data.get("items") or [])
            if isinstance(b, dict)
        ).items()))

    # 5. Bids reconciledAt freshness (supports split data/bids/index.json & legacy data/bids.json)
    bids_data = load_bids_index_only(root)
    bids_cadence = (layers_cfg.get("bids") or {}).get("cadenceDays") or 14
    bids_reconciled = None
    bids_reconciled_overdue = False
    bids_by_rkey = {}
    bids_by_cno_list = {}
    if isinstance(bids_data, dict):
        bids_reconciled = bids_data.get("reconciledAt")
        rc_date = _parse_date(bids_reconciled)
        if rc_date:
            eff_bids_cadence = bids_cadence + holiday_shift_days_for_interval(
                rc_date, rc_date + datetime.timedelta(days=bids_cadence), holiday_windows
            )
            if (today_date - rc_date).days > eff_bids_cadence:
                bids_reconciled_overdue = True
        bids_by_rkey, bids_by_cno_list = build_bid_lookup(bids_data.get("items") or [])

    # 6. Proposals per-item lastVerifiedAt & source freshness + review queue
    props_data = _read_json_optional(root / "data" / "proposals.json")
    props_cadence = (layers_cfg.get("proposals") or {}).get("cadenceDays") or 31
    overdue_proposals = []
    stale_proposals = []
    council_ret_by_id = {}
    ci_data = _read_json_optional(root / "data" / "council" / "index.json")
    if isinstance(ci_data, dict):
        for city in ci_data.get("cities") or []:
            cid = city.get("cityId")
            if not cid:
                continue
            det = _read_json_optional(root / "data" / "council" / f"{cid}.json")
            if isinstance(det, dict):
                for it in det.get("items") or []:
                    if isinstance(it, dict) and it.get("id") and it.get("retrievedAt"):
                        council_ret_by_id[it["id"]] = str(it["retrievedAt"])[:10]

    if isinstance(props_data, dict):
        budgets_upd_fallback = _parse_date((budgets_data or {}).get("updatedAt"))
        plans_upd_raw = (plans_data or {}).get("updatedAt")
        for prop in props_data.get("items") or []:
            if not isinstance(prop, dict):
                continue
            pid = prop.get("id")
            pcity = prop.get("cityId")
            lv = prop.get("lastVerifiedAt")
            lv_date = _parse_date(lv)
            eff_props_cadence = props_cadence
            if lv_date is not None:
                eff_props_cadence += holiday_shift_days_for_interval(
                    lv_date, lv_date + datetime.timedelta(days=props_cadence), holiday_windows
                )
            if lv_date is None or (today_date - lv_date).days > eff_props_cadence:
                overdue_proposals.append({
                    "id": pid,
                    "lastVerifiedAt": lv,
                    "ageDays": (today_date - lv_date).days if lv_date else None,
                    "cadenceDays": props_cadence,
                    "effectiveCadenceDays": eff_props_cadence,
                })
            if lv_date is not None:
                reasons = []
                refs = prop.get("evidenceRefs") if isinstance(prop.get("evidenceRefs"), dict) else {}
                for pref in refs.get("plans") or []:
                    if isinstance(pref, str) and ":" in pref:
                        rc, rk = pref.split(":", 1)
                        sec = (plans_by_city.get(rc) or {}).get(rk)
                        pr_raw = (sec.get("retrievedAt") if isinstance(sec, dict) else None) or plans_upd_raw
                        pr_date = _parse_date(pr_raw)
                        if pr_date and pr_date > lv_date:
                            reasons.append(f"plan:{pref}({pr_raw})")
                for bref in refs.get("budgets") or []:
                    b_city_obj = budgets_by_city.get(bref) or budgets_by_city.get(pcity)
                    city_bu = _parse_date((b_city_obj or {}).get("updatedAt")) or budgets_upd_fallback
                    if city_bu and city_bu > lv_date:
                        reasons.append(f"budgets:{bref}({city_bu.isoformat()})")
                for bref in refs.get("bids") or []:
                    bo = resolve_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=pcity)
                    bd = _parse_date(bo.get("openDate")) if bo else None
                    if bd and bd > lv_date:
                        reasons.append(f"bid:{bref}({bo.get('openDate')})")
                for cid_ref in refs.get("councils") or []:
                    cd = _parse_date(council_ret_by_id.get(cid_ref))
                    if cd and cd > lv_date:
                        reasons.append(f"council:{cid_ref}({cd.isoformat()})")
                if reasons:
                    stale_proposals.append({
                        "id": pid,
                        "lastVerifiedAt": lv,
                        "reasons": reasons,
                    })

    queue_data = _read_json_optional(root / "state" / "proposal-review-queue.json")
    queue_summary = {"open": 0, "in_review": 0, "orderedRiskOpen": 0, "total": 0}
    if isinstance(queue_data, dict):
        q_items = queue_data.get("items") or []
        queue_summary = {
            "total": len(q_items),
            "open": sum(1 for q in q_items if isinstance(q, dict) and q.get("status") == "open"),
            "in_review": sum(1 for q in q_items if isinstance(q, dict) and q.get("status") == "in_review"),
            "orderedRiskOpen": sum(
                1 for q in q_items
                if isinstance(q, dict) and q.get("status") in ("open", "in_review") and q.get("orderedRisk")
            ),
        }

    # 7. Product keywords ledger freshness
    pk_data = _read_json_optional(root / "config" / "product-keywords.json")
    pk_info = None
    if isinstance(pk_data, dict):
        pk_upd = pk_data.get("updatedAt")
        pk_date = _parse_date(pk_upd)
        pk_age = (today_date - pk_date).days if pk_date else None
        pk_info = {
            "updatedAt": pk_upd,
            "ageDays": pk_age,
            "cadenceDays": DEFAULT_PK_CADENCE_DAYS,
            "state": "OVERDUE" if (pk_age is None or pk_age > DEFAULT_PK_CADENCE_DAYS) else "ok",
        }

    # 8. Scheduled events due date checks
    overdue_events = []
    upcoming_events = []
    for ev in sources.get("scheduledEvents") or []:
        if not isinstance(ev, dict):
            continue
        if ev.get("status") != "upcoming":
            continue
        due = _parse_date(ev.get("dueDate"))
        if due and due < today_date:
            overdue_events.append({
                "id": ev.get("id"),
                "cityId": ev.get("cityId"),
                "layer": ev.get("layer"),
                "dueDate": ev.get("dueDate"),
                "title": ev.get("title"),
            })
        elif due and (due - today_date).days <= 14:
            upcoming_events.append({
                "id": ev.get("id"),
                "cityId": ev.get("cityId"),
                "layer": ev.get("layer"),
                "dueDate": ev.get("dueDate"),
                "daysLeft": (due - today_date).days,
                "title": ev.get("title"),
            })

    strict_issues = []
    if overdue_layers:
        strict_issues.append(f"overdue_layers:{','.join(overdue_layers)}")
    if fetch_error_cells:
        strict_issues.append(f"fetch_error_cells:{len(fetch_error_cells)}")
    if overdue_ledger_cells:
        strict_issues.append(f"overdue_ledger_cells:{len(overdue_ledger_cells)}")
    if stale_plan_sections:
        strict_issues.append(f"stale_plan_sections:{len(stale_plan_sections)}")
    if bids_reconciled_overdue:
        strict_issues.append("bids_reconciled_overdue")
    if overdue_proposals:
        strict_issues.append(f"overdue_proposals:{len(overdue_proposals)}")
    if stale_proposals:
        strict_issues.append(f"stale_proposals:{len(stale_proposals)}")
    if queue_summary["orderedRiskOpen"] > 0:
        strict_issues.append(f"ordered_risk_open:{queue_summary['orderedRiskOpen']}")
    if overdue_events:
        strict_issues.append(f"overdue_events:{len(overdue_events)}")

    return {
        "today": today_str,
        "holidayShiftEnabled": bool(holiday_windows),
        "holidayWindows": holiday_windows,
        "layers": layer_reports,
        "overdueLayers": overdue_layers,
        "ledger": {
            "fetchErrorCells": fetch_error_cells,
            "overdueCells": overdue_ledger_cells,
        },
        "plans": {
            "staleSections": stale_plan_sections,
        },
        "budgets": {
            "statusCounts": budget_status_counts,
        },
        "bids": {
            "reconciledAt": bids_reconciled,
            "reconciledOverdue": bids_reconciled_overdue,
        },
        "proposals": {
            "overdue": overdue_proposals,
            "stale": stale_proposals,
            "reviewQueue": queue_summary,
        },
        "productKeywords": pk_info,
        "events": {
            "overdue": overdue_events,
            "upcomingSoon": upcoming_events,
        },
        "strictIssues": strict_issues,
        "ok": len(strict_issues) == 0,
    }


def _print_text_report(report):
    for name, info in report["layers"].items():
        if info["ageDays"] is None:
            print(f"{name}: updatedAt={info['updatedAt']} cadence=unknown")
        else:
            print(
                f"{name}: updatedAt={info['updatedAt']} age={info['ageDays']}d "
                f"cadence={info['cadenceDays']}d {info['state']}"
            )
    if report["overdueLayers"]:
        print("overdue:", ", ".join(report["overdueLayers"]))

    if report["ledger"]["fetchErrorCells"]:
        print(f"ledger fetch_error cells: {len(report['ledger']['fetchErrorCells'])}")
    if report["ledger"]["overdueCells"]:
        print(f"ledger overdue cells: {len(report['ledger']['overdueCells'])}")
    if report["plans"]["staleSections"]:
        print(
            "plans stale sections:",
            ", ".join(x["ref"] for x in report["plans"]["staleSections"][:10]),
        )
    if report["bids"]["reconciledOverdue"]:
        print(f"bids reconciledAt OVERDUE: {report['bids']['reconciledAt']}")
    if report["proposals"]["overdue"]:
        print(f"proposals overdue (lastVerifiedAt): {len(report['proposals']['overdue'])}")
    if report["proposals"]["stale"]:
        print(f"proposals stale (source newer): {len(report['proposals']['stale'])}")
    q = report["proposals"]["reviewQueue"]
    if q["open"] or q["in_review"] or q["orderedRiskOpen"]:
        print(
            f"review queue: open={q['open']} in_review={q['in_review']} "
            f"orderedRiskOpen={q['orderedRiskOpen']}"
        )
    pk = report["productKeywords"]
    if pk and pk["state"] != "ok":
        print(f"product_keywords: updatedAt={pk['updatedAt']} age={pk['ageDays']}d {pk['state']}")
    if report["events"]["overdue"]:
        print(
            "overdue events:",
            ", ".join(f"{e['id']}({e['dueDate']})" for e in report["events"]["overdue"]),
        )
    if report["events"]["upcomingSoon"]:
        print(
            "upcoming events (<=14d):",
            ", ".join(
                f"{e['id']}({e['dueDate']}, {e['daysLeft']}d)"
                for e in report["events"]["upcomingSoon"]
            ),
        )


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Check data freshness across all 5 layers.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--today", default=datetime.date.today().isoformat())
    parser.add_argument("--format", choices=("text", "json"), default="text")
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("--no-holiday-shift", action="store_true",
                        help="Disable year-end/holiday window freshness shift (override config)")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    report = check_freshness(
        root=pathlib.Path(args.root),
        today=args.today,
        apply_holiday_shift=not args.no_holiday_shift,
    )
    if args.format == "json":
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        _print_text_report(report)
    return 1 if (args.strict and not report["ok"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
