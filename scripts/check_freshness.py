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
DEFAULT_PK_CADENCE_DAYS = 183
PLAN_CHECK_SECTIONS = ("comprehensivePlan", "dxPlan", "mayorPolicy")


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


def check_freshness(root=ROOT, today=None):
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

    # 1. Layer-level cadence checks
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
                "state": "unknown",
            }
            continue
        age = (today_date - upd_date).days
        is_overdue = age > cadence
        if is_overdue:
            overdue_layers.append(name)
        layer_reports[name] = {
            "updatedAt": updated,
            "ageDays": age,
            "cadenceDays": cadence,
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
            if nc and nc < today_date:
                overdue_ledger_cells.append({
                    "cell": cell_id,
                    "state": cell.get("state"),
                    "nextCheckAt": cell.get("nextCheckAt"),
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
                if rdate is None or (today_date - rdate).days > plans_cadence:
                    age = (today_date - rdate).days if rdate else None
                    stale_plan_sections.append({
                        "ref": f"{cid}:{skey}",
                        "retrievedAt": ret,
                        "ageDays": age,
                        "cadenceDays": plans_cadence,
                    })

    # 4. Budgets status overview
    budgets_data = _read_json_optional(root / "data" / "budgets.json")
    budget_status_counts = {}
    if isinstance(budgets_data, dict):
        budget_status_counts = dict(sorted(collections.Counter(
            b.get("status") or "UNKNOWN"
            for b in (budgets_data.get("items") or [])
            if isinstance(b, dict)
        ).items()))

    # 5. Bids reconciledAt freshness
    bids_data = _read_json_optional(root / "data" / "bids.json")
    bids_cadence = (layers_cfg.get("bids") or {}).get("cadenceDays") or 14
    bids_reconciled = None
    bids_reconciled_overdue = False
    bids_by_cno = {}
    if isinstance(bids_data, dict):
        bids_reconciled = bids_data.get("reconciledAt")
        rc_date = _parse_date(bids_reconciled)
        if rc_date and (today_date - rc_date).days > bids_cadence:
            bids_reconciled_overdue = True
        bids_by_cno = {
            b.get("controlNo"): b
            for b in (bids_data.get("items") or [])
            if isinstance(b, dict) and b.get("controlNo")
        }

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
        budgets_upd = _parse_date((budgets_data or {}).get("updatedAt"))
        plans_upd_raw = (plans_data or {}).get("updatedAt")
        for prop in props_data.get("items") or []:
            if not isinstance(prop, dict):
                continue
            pid = prop.get("id")
            lv = prop.get("lastVerifiedAt")
            lv_date = _parse_date(lv)
            if lv_date is None or (today_date - lv_date).days > props_cadence:
                overdue_proposals.append({
                    "id": pid,
                    "lastVerifiedAt": lv,
                    "ageDays": (today_date - lv_date).days if lv_date else None,
                    "cadenceDays": props_cadence,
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
                if refs.get("budgets") and budgets_upd and budgets_upd > lv_date:
                    reasons.append(f"budgets({budgets_upd.isoformat()})")
                for cno in refs.get("bids") or []:
                    bo = bids_by_cno.get(cno)
                    bd = _parse_date(bo.get("openDate")) if bo else None
                    if bd and bd > lv_date:
                        reasons.append(f"bid:{cno}({bo.get('openDate')})")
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
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    report = check_freshness(root=pathlib.Path(args.root), today=args.today)
    if args.format == "json":
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        _print_text_report(report)
    return 1 if (args.strict and not report["ok"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
