#!/usr/bin/env python3
"""Build and maintain the collection ledger from the public council data.

Every municipality x session cell exists explicitly with a state, so a
missing collection can never look like a confirmed zero:
  complete                        all adopted items confirmed (or closed) AND
                                  populationCount verified (fetched >= population)
                                  AND no fetchError
  complete_unverified_population  all adopted items confirmed (or closed) AND
                                  no fetchError, but populationCount is still null
  partial                         some items still provisional/unknown, or
                                  populationCount > fetchedCount
  pending_publication             answers not yet published (latest session or
                                  known gap)
  fetch_error                     latest patrol attempt failed (preserves prior
                                  data and never silently clears fetchError)
  not_attempted                   no items collected yet
  confirmed_zero                  explicitly verified zero items in official source

In addition to status counts derived from data/council/index.json, each cell
retains patrol/attempt-tracking fields across rebuilds:
  populationCount     official list total (null when not yet confirmed)
  fetchedCount        number of items fetched (>= adopted when not explicit)
  lastCheckedAt       ISO date of last check/attempt
  nextCheckAt         ISO date for next check (null when complete*/confirmed_zero)
  attempts            cumulative patrol/fetch attempt count (idempotent per key)
  fetchError          null or {occurredAt, code, message, url}
  lastAttemptKey      idempotency key of the most recently applied attempt

Planned future sessions can be declared in config/sessions.json or passed via
--add-session YYYY-MM so cells are pre-generated as not_attempted before any
council items exist. Maintenance windows are read from config/sources.json
(recurring month-day windows supported).

Parallel safety:
  - main() holds an exclusive FileLock across read-modify-write and writes
    state/collection-ledger.json atomically (tmp + fsync + os.replace).
  - Multiple cell updates can also be merged via --batch-attempts or
    --merge-attempts-dir.
"""
import argparse
import collections
import datetime
import hashlib
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from app_meta import PLAN_KEYS, VALID_LEDGER_STATES  # noqa: E402
from atomic_io import FileLock, atomic_write_json  # noqa: E402
from bids_loader import build_bid_lookup, load_bids_index_only, resolve_bid_ref  # noqa: E402
from check_freshness import (  # noqa: E402
    holiday_shift_days_for_interval,
    load_holiday_windows,
    shift_date_if_in_holiday_window,
)

KNOWN_GAPS_PATH = ROOT / "config" / "known-gaps.json"
SESSIONS_CONFIG_REL = pathlib.Path("config") / "sessions.json"
SOURCES_CONFIG_REL = pathlib.Path("config") / "sources.json"
STATES = list(VALID_LEDGER_STATES)
SESSION_KEY_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
MONTH_DAY_RE = re.compile(r"^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$")

# Fallback recurring window used only when config/sources.json omits maintenanceWindows.
MAINTENANCE_WINDOWS = {
    "ageo": [
        {
            "monthDayStart": "12-29",
            "monthDayEnd": "01-04",
            "resumeMonthDay": "01-05",
        }
    ],
}
DEFAULT_RECHECK_DAYS = 7


def _validate_session_key(value, label="sessionKey"):
    if not isinstance(value, str) or not SESSION_KEY_RE.match(value):
        raise ValueError(f"invalid {label}: {value!r} (expected YYYY-MM)")
    return value


def _parse_iso_date(value, label):
    if value is None:
        return None
    try:
        return datetime.date.fromisoformat(value).isoformat()
    except (TypeError, ValueError) as exc:
        raise ValueError(f"invalid ISO date for {label}: {value!r}") from exc


def load_known_gaps(root=ROOT):
    path = pathlib.Path(root) / "config" / "known-gaps.json"
    return json.loads(path.read_text(encoding="utf-8"))


def load_planned_sessions(root=ROOT):
    """Load planned/known session keys from config/sessions.json if present."""
    path = pathlib.Path(root) / SESSIONS_CONFIG_REL
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    out = []
    if isinstance(data, dict):
        for key in ("sessions", "plannedSessions"):
            vals = data.get(key)
            if isinstance(vals, list):
                for v in vals:
                    if v is not None:
                        out.append(_validate_session_key(v, f"sessions.json {key}"))
    elif isinstance(data, list):
        for v in data:
            if v is not None:
                out.append(_validate_session_key(v, "sessions.json"))
    return sorted(set(out))


def load_maintenance_windows(root=ROOT):
    """Load per-city maintenance windows from config/sources.json with fallback."""
    path = pathlib.Path(root) / SOURCES_CONFIG_REL
    windows = {}
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
        for row in data.get("councilSources") or []:
            if not isinstance(row, dict):
                continue
            cid = row.get("cityId")
            mw = row.get("maintenanceWindows")
            if cid and isinstance(mw, list) and mw:
                windows[cid] = mw
    if not windows:
        return {cid: list(w) for cid, w in MAINTENANCE_WINDOWS.items()}
    return windows


def load_existing_ledger(root=ROOT):
    path = pathlib.Path(root) / "state" / "collection-ledger.json"
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    by_key = {}
    for cell in data.get("cells", []):
        key = (cell.get("cityId"), cell.get("sessionKey"))
        if key[0] and key[1]:
            by_key[key] = cell
    return by_key


def find_known_gap_entry(known_gaps, city_id, session_key):
    """Return (state, is_wildcard) for a matching known-gaps entry, or (None, False)."""
    valid_states = set(STATES)
    exact = next(
        (g for g in known_gaps
         if g.get("cityId") == city_id and g.get("sessionKey") == session_key),
        None,
    )
    if exact and exact.get("state") in valid_states:
        return exact["state"], False
    wildcard = next(
        (g for g in known_gaps
         if g.get("cityId") == "*" and g.get("sessionKey") == session_key),
        None,
    )
    if wildcard and wildcard.get("state") in valid_states:
        return wildcard["state"], True
    return None, False


def find_known_gap_state(known_gaps, city_id, session_key):
    state, _ = find_known_gap_entry(known_gaps, city_id, session_key)
    return state


def _parse_month_day(md_str):
    if not isinstance(md_str, str) or not MONTH_DAY_RE.match(md_str):
        raise ValueError(f"invalid month-day value: {md_str!r} (expected MM-DD)")
    return int(md_str[:2]), int(md_str[3:5])


def _apply_maintenance_window(candidate, window):
    """If ``candidate`` falls inside ``window``, return the resume date; else None."""
    if isinstance(window, tuple) and len(window) == 3:
        start, end, resume = window
        if start <= candidate <= end:
            return resume
        return None
    if not isinstance(window, dict):
        return None

    # Fixed ISO date window
    if window.get("start") and window.get("end") and window.get("resume"):
        start = datetime.date.fromisoformat(window["start"])
        end = datetime.date.fromisoformat(window["end"])
        resume = datetime.date.fromisoformat(window["resume"])
        if start <= candidate <= end:
            return resume
        return None

    # Annual recurring month-day window (handles year-boundary crossing e.g. 12-29..01-04)
    md_s = window.get("monthDayStart")
    md_e = window.get("monthDayEnd")
    md_r = window.get("resumeMonthDay")
    if md_s and md_e and md_r:
        sm, sd = _parse_month_day(md_s)
        em, ed = _parse_month_day(md_e)
        rm, rd = _parse_month_day(md_r)
        y = candidate.year
        if (sm, sd) <= (em, ed):
            start = datetime.date(y, sm, sd)
            end = datetime.date(y, em, ed)
            if start <= candidate <= end:
                resume = datetime.date(y, rm, rd)
                if resume <= end:
                    resume = datetime.date(y + 1, rm, rd)
                return resume
        else:
            # Cross-year window: check [y-1:sm-sd .. y:em-ed] and [y:sm-sd .. y+1:em-ed]
            for start_year in (y - 1, y):
                start = datetime.date(start_year, sm, sd)
                end = datetime.date(start_year + 1, em, ed)
                if start <= candidate <= end:
                    resume = datetime.date(start_year + 1, rm, rd)
                    if resume <= end:
                        resume = datetime.date(start_year + 2, rm, rd)
                    return resume
    return None


def default_next_check_at(city_id, last_checked_str, maintenance_windows=None, holiday_windows=None):
    base = datetime.date.fromisoformat(last_checked_str)
    candidate = base + datetime.timedelta(days=DEFAULT_RECHECK_DAYS)
    mw_map = maintenance_windows if maintenance_windows is not None else MAINTENANCE_WINDOWS
    raw = mw_map.get(city_id)
    windows = raw if isinstance(raw, list) else ([raw] if raw else [])
    matched_city_window = False
    for window in windows:
        shifted = _apply_maintenance_window(candidate, window)
        if shifted is not None:
            candidate = shifted
            matched_city_window = True
            break
    if not matched_city_window and holiday_windows:
        shift_days = holiday_shift_days_for_interval(base, candidate, holiday_windows)
        if shift_days > 0:
            candidate = candidate + datetime.timedelta(days=shift_days)
    return candidate.isoformat()


def _compute_attempt_key(update):
    attempt_id = update.get("attemptId")
    if isinstance(attempt_id, str) and attempt_id.strip():
        return f"id:{attempt_id.strip()}"
    sig_payload = {
        "checkedAt": update.get("checkedAt"),
        "population": update.get("population"),
        "fetched": update.get("fetched"),
        "fetchError": update.get("fetchError"),
        "errorCode": update.get("errorCode"),
        "errorUrl": update.get("errorUrl"),
        "clearError": bool(update.get("clearError")),
        "confirmedZero": update.get("confirmedZero"),
        "nextCheck": update.get("nextCheck"),
    }
    raw = json.dumps(sig_payload, ensure_ascii=False, sort_keys=True)
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]
    return f"sig:{digest}"


def _normalize_attempt_update(raw):
    if not isinstance(raw, dict):
        raise ValueError(f"attempt update must be an object, got {type(raw).__name__}")
    city_id = raw.get("cityId")
    session_key = _validate_session_key(raw.get("sessionKey"), "sessionKey")
    return {
        "cityId": city_id,
        "sessionKey": session_key,
        "population": raw.get("population"),
        "fetched": raw.get("fetched"),
        "checkedAt": _parse_iso_date(raw.get("checkedAt"), "checkedAt") if raw.get("checkedAt") else None,
        "nextCheck": _parse_iso_date(raw.get("nextCheck"), "nextCheck") if raw.get("nextCheck") else None,
        "fetchError": raw.get("fetchError"),
        "errorCode": raw.get("errorCode"),
        "errorUrl": raw.get("errorUrl"),
        "clearError": bool(raw.get("clearError")),
        "confirmedZero": None if raw.get("confirmedZero") is None else bool(raw.get("confirmedZero")),
        "attemptId": raw.get("attemptId"),
    }


def _read_json_optional(path):
    p = pathlib.Path(path)
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def _add_days_iso(date_str, days):
    if not date_str or not isinstance(days, int) or isinstance(days, bool) or days < 1:
        return None
    try:
        return (datetime.date.fromisoformat(str(date_str)[:10]) + datetime.timedelta(days=days)).isoformat()
    except ValueError:
        return None


def _load_layer_cadences(root):
    path = pathlib.Path(root) / SOURCES_CONFIG_REL
    defaults = {"council": 7, "bids": 14, "budgets": 92, "plans": 183, "proposals": 31}
    if not path.exists():
        return defaults
    data = json.loads(path.read_text(encoding="utf-8"))
    layers_cfg = data.get("layers") if isinstance(data.get("layers"), dict) else {}
    out = dict(defaults)
    for k in defaults:
        cad = (layers_cfg.get(k) or {}).get("cadenceDays")
        if isinstance(cad, int) and not isinstance(cad, bool) and cad >= 1:
            out[k] = cad
    return out


def _build_all_layer_summaries(root, cities, index, cells):
    """Build 5-layer summary entries (council, bids, budgets, plans, proposals)."""
    cadences = _load_layer_cadences(root)
    city_name_map = {c["cityId"]: c["name"] for c in cities}
    all_dates = []
    if index.get("updatedAt"):
        all_dates.append(index["updatedAt"])

    # 1. council
    cell_by_state = dict(sorted(collections.Counter(c["state"] for c in cells).items()))
    pending_dates = sorted(c["nextCheckAt"] for c in cells if c.get("nextCheckAt"))
    council_summary = {
        "updatedAt": index.get("updatedAt"),
        "cadenceDays": cadences["council"],
        "totalCells": len(cells),
        "byState": cell_by_state,
        "fetchErrorCount": cell_by_state.get("fetch_error", 0),
        "nextCheckEarliest": pending_dates[0] if pending_dates else None,
    }

    # 2. bids
    bids_data = load_bids_index_only(root)
    bids_summary = None
    if isinstance(bids_data, dict):
        b_updated = bids_data.get("updatedAt")
        if b_updated:
            all_dates.append(b_updated)
        b_items = bids_data.get("items") or []
        b_ex = bids_data.get("exceptions") or []
        b_deleted = bids_data.get("deletedRecords") or []
        b_next = _add_days_iso(b_updated, cadences["bids"])
        by_city = []
        total_verified = 0
        total_unverified = 0
        total_active_ex = 0
        for c in cities:
            cid = c["cityId"]
            sub_items = [x for x in b_items if isinstance(x, dict) and x.get("cityId") == cid]
            open_dates = sorted(x["openDate"] for x in sub_items if x.get("openDate"))

            def _item_channel(it):
                cno = str(it.get("controlNo") or "")
                dls = it.get("directLinkStatus") or ""
                url = str(it.get("officialUrl") or "")
                if cno.startswith("市HP-") or cno.startswith("契第"):
                    return "city_hp"
                if dls in ("direct_pdf_verified", "direct_page_verified", "list_page_verified"):
                    return "city_hp"
                if url and "pref.saitama.lg.jp" not in url and "ebid2.pref.saitama.lg.jp" not in url:
                    return "city_hp"
                return "ebid"

            unk_ex = 0
            superseded_ex = 0
            for ex in b_ex:
                if not isinstance(ex, dict) or ex.get("cityId") != cid or ex.get("status") != "UNKNOWN":
                    continue
                ex_cat = ex.get("category")
                ex_ch = ex.get("channel")
                ex_end = ex.get("periodEnd")
                is_superseded = False
                if ex_end:
                    for it in sub_items:
                        if it.get("category") != ex_cat:
                            continue
                        if ex_ch is not None and _item_channel(it) != ex_ch:
                            continue
                        od = it.get("openDate") or ""
                        if od and od > ex_end:
                            is_superseded = True
                            break
                if is_superseded:
                    superseded_ex += 1
                else:
                    unk_ex += 1
            total_active_ex += unk_ex
            verified_cnt = sum(
                1 for x in sub_items
                if x.get("verificationStatus") in ("VERIFIED", "VERIFIED_CORRECTED")
            )
            unverified_cnt = sum(
                1 for x in sub_items
                if x.get("verificationStatus") == "UNVERIFIED"
            )
            total_verified += verified_cnt
            total_unverified += unverified_cnt
            ver_rate = round(verified_cnt / len(sub_items), 4) if sub_items else 0.0
            c_state = (
                "complete"
                if (sub_items and unk_ex == 0 and unverified_cnt == 0)
                else ("partial" if sub_items else "not_attempted")
            )
            by_city.append({
                "cityId": cid,
                "name": city_name_map.get(cid, cid),
                "itemCount": len(sub_items),
                "verifiedCount": verified_cnt,
                "unverifiedCount": unverified_cnt,
                "verificationRate": ver_rate,
                "latestOpenDate": open_dates[-1] if open_dates else None,
                "unknownExceptionCount": unk_ex,
                "supersededExceptionCount": superseded_ex,
                "state": c_state,
            })
        overall_ver_rate = round(total_verified / len(b_items), 4) if b_items else 0.0
        bids_summary = {
            "updatedAt": b_updated,
            "reconciledAt": bids_data.get("reconciledAt"),
            "cadenceDays": cadences["bids"],
            "nextCheckAt": b_next,
            "totalItems": len(b_items),
            "verifiedCount": total_verified,
            "unverifiedCount": total_unverified,
            "verificationRate": overall_ver_rate,
            "exceptionsCount": len(b_ex),
            "activeExceptionsCount": total_active_ex,
            "deletedRecordsCount": len(b_deleted),
            "byCity": by_city,
        }

    # 3. budgets
    budgets_data = _read_json_optional(root / "data" / "budgets.json")
    budgets_summary = None
    if isinstance(budgets_data, dict):
        bu_updated = budgets_data.get("updatedAt")
        if bu_updated:
            all_dates.append(bu_updated)
        bu_items = budgets_data.get("items") or []
        bu_by_cid = {x.get("cityId"): x for x in bu_items if isinstance(x, dict) and x.get("cityId")}
        bu_next = _add_days_iso(bu_updated, cadences["budgets"])
        by_city = []
        for c in cities:
            cid = c["cityId"]
            obj = bu_by_cid.get(cid)
            if not obj:
                by_city.append({
                    "cityId": cid,
                    "name": city_name_map.get(cid, cid),
                    "fiscalYear": None,
                    "status": "MISSING",
                    "itemCount": 0,
                    "lastCheckedAt": None,
                    "nextCheckAt": bu_next,
                    "state": "not_attempted",
                })
                continue
            status = obj.get("status")
            c_state = "complete" if status == "VERIFIED" else (
                "partial" if status in ("UNVERIFIED_CANDIDATE", "NEEDS_REVALIDATION") else "pending_publication"
            )
            city_bu_upd = obj.get("updatedAt") or bu_updated
            city_bu_next = _add_days_iso(city_bu_upd, cadences["budgets"]) or bu_next
            by_city.append({
                "cityId": cid,
                "name": city_name_map.get(cid, cid),
                "fiscalYear": obj.get("fiscalYear"),
                "status": status,
                "itemCount": len(obj.get("items") or []),
                "archiveCount": len(obj.get("archives") or []),
                "lastCheckedAt": city_bu_upd,
                "nextCheckAt": city_bu_next,
                "state": c_state,
            })
        budgets_summary = {
            "updatedAt": bu_updated,
            "cadenceDays": cadences["budgets"],
            "nextCheckAt": bu_next,
            "totalCities": len(bu_items),
            "byCity": by_city,
        }

    # 4. plans
    plans_data = _read_json_optional(root / "data" / "plans.json")
    plans_summary = None
    if isinstance(plans_data, dict):
        pl_updated = plans_data.get("updatedAt")
        if pl_updated:
            all_dates.append(pl_updated)
        pl_items = plans_data.get("items") or []
        pl_by_cid = {x.get("cityId"): x for x in pl_items if isinstance(x, dict) and x.get("cityId")}
        pl_next = _add_days_iso(pl_updated, cadences["plans"])
        by_city = []
        for c in cities:
            cid = c["cityId"]
            obj = pl_by_cid.get(cid)
            if not obj:
                by_city.append({
                    "cityId": cid,
                    "name": city_name_map.get(cid, cid),
                    "oldestRetrievedAt": None,
                    "newestRetrievedAt": None,
                    "mayorPolicyStatus": None,
                    "sections": {},
                    "nextCheckAt": pl_next,
                    "state": "not_attempted",
                })
                continue
            sections = {}
            sec_dates = []
            for skey in PLAN_KEYS:
                sec = obj.get(skey)
                if not isinstance(sec, dict):
                    continue
                ret = sec.get("retrievedAt")
                if ret:
                    sec_dates.append(ret)
                sec_entry = {"retrievedAt": ret, "hasPdf": bool(sec.get("pdfUrl"))}
                if skey == "mayorPolicy":
                    sec_entry["status"] = sec.get("status")
                sections[skey] = sec_entry
            mp_status = (obj.get("mayorPolicy") or {}).get("status")
            c_state = "complete" if mp_status in ("CONFIRMED", "ACCEPTED_ALTERNATIVE") else "partial"
            sec_dates_sorted = sorted(sec_dates)
            city_next = _add_days_iso(sec_dates_sorted[0], cadences["plans"]) if sec_dates_sorted else pl_next
            by_city.append({
                "cityId": cid,
                "name": city_name_map.get(cid, cid),
                "oldestRetrievedAt": sec_dates_sorted[0] if sec_dates_sorted else None,
                "newestRetrievedAt": sec_dates_sorted[-1] if sec_dates_sorted else None,
                "mayorPolicyStatus": mp_status,
                "sections": sections,
                "nextCheckAt": city_next,
                "state": c_state,
            })
        plans_summary = {
            "updatedAt": pl_updated,
            "cadenceDays": cadences["plans"],
            "nextCheckAt": pl_next,
            "totalCities": len(pl_items),
            "byCity": by_city,
        }

    # 5. proposals + review queue
    props_data = _read_json_optional(root / "data" / "proposals.json")
    queue_data = _read_json_optional(root / "state" / "proposal-review-queue.json")
    proposals_summary = None
    if isinstance(props_data, dict):
        pr_updated = props_data.get("updatedAt")
        if pr_updated:
            all_dates.append(pr_updated)
        pr_items = props_data.get("items") or []
        lv_dates = sorted(p["lastVerifiedAt"] for p in pr_items if isinstance(p, dict) and p.get("lastVerifiedAt"))

        pl_by_cid = {x.get("cityId"): x for x in ((plans_data or {}).get("items") or []) if isinstance(x, dict)}
        bu_by_cid = {x.get("cityId"): x for x in ((budgets_data or {}).get("items") or []) if isinstance(x, dict)}
        bids_by_rkey, bids_by_cno_list = build_bid_lookup((bids_data or {}).get("items") or [])
        c_ret_by_id = {}
        for c in cities:
            det = _read_json_optional(root / "data" / "council" / f"{c['cityId']}.json")
            if isinstance(det, dict):
                for it in det.get("items") or []:
                    if isinstance(it, dict) and it.get("id") and it.get("retrievedAt"):
                        c_ret_by_id[it["id"]] = str(it["retrievedAt"])[:10]

        stale_count = 0
        for p in pr_items:
            if not isinstance(p, dict):
                continue
            lv = p.get("lastVerifiedAt")
            if not lv:
                stale_count += 1
                continue
            refs = p.get("evidenceRefs") if isinstance(p.get("evidenceRefs"), dict) else {}
            is_stale = False
            for pref in refs.get("plans") or []:
                if isinstance(pref, str) and ":" in pref:
                    rc, rk = pref.split(":", 1)
                    sec = (pl_by_cid.get(rc) or {}).get(rk)
                    pr_date = (sec.get("retrievedAt") if isinstance(sec, dict) else None) or (plans_data or {}).get("updatedAt")
                    if pr_date and pr_date > lv:
                        is_stale = True
            if refs.get("budgets") and isinstance(budgets_data, dict):
                for bref in refs.get("budgets") or []:
                    b_city = bu_by_cid.get(bref) or bu_by_cid.get(p.get("cityId"))
                    bu_d = (b_city.get("updatedAt") if isinstance(b_city, dict) else None) or budgets_data.get("updatedAt")
                    if bu_d and bu_d > lv:
                        is_stale = True
            for bref in refs.get("bids") or []:
                bo = resolve_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=p.get("cityId"))
                if bo and bo.get("openDate") and bo["openDate"] > lv:
                    is_stale = True
            for cid_ref in refs.get("councils") or []:
                cd = c_ret_by_id.get(cid_ref)
                if cd and cd > lv:
                    is_stale = True
            if is_stale:
                stale_count += 1

        q_items = (queue_data.get("items") or []) if isinstance(queue_data, dict) else []
        q_open = sum(1 for q in q_items if isinstance(q, dict) and q.get("status") == "open")
        q_in_review = sum(1 for q in q_items if isinstance(q, dict) and q.get("status") == "in_review")
        q_ordered_risk = sum(
            1 for q in q_items
            if isinstance(q, dict) and q.get("status") in ("open", "in_review") and q.get("orderedRisk")
        )
        proposals_summary = {
            "updatedAt": pr_updated,
            "cadenceDays": cadences["proposals"],
            "nextCheckAt": _add_days_iso(pr_updated, cadences["proposals"]),
            "totalItems": len(pr_items),
            "oldestLastVerifiedAt": lv_dates[0] if lv_dates else None,
            "newestLastVerifiedAt": lv_dates[-1] if lv_dates else None,
            "staleCount": stale_count,
            "reviewQueue": {
                "open": q_open,
                "in_review": q_in_review,
                "orderedRiskOpen": q_ordered_risk,
            },
        }

    layers_summary = {"council": council_summary}
    if bids_summary is not None:
        layers_summary["bids"] = bids_summary
    if budgets_summary is not None:
        layers_summary["budgets"] = budgets_summary
    if plans_summary is not None:
        layers_summary["plans"] = plans_summary
    if proposals_summary is not None:
        layers_summary["proposals"] = proposals_summary
    return layers_summary, all_dates


def build_ledger(root=ROOT, attempt_update=None, attempt_updates=None, add_sessions=None, apply_holiday_shift=True):
    root = pathlib.Path(root)
    index = json.loads(
        (root / "data" / "council" / "index.json").read_text(encoding="utf-8"))
    known_gaps = load_known_gaps(root)
    existing_cells = load_existing_ledger(root)
    planned_sessions = load_planned_sessions(root)
    maintenance_windows = load_maintenance_windows(root)
    holiday_windows = load_holiday_windows(root=root, apply_holiday_shift=apply_holiday_shift)
    items = index["items"]
    valid_cities = {c["cityId"] for c in index["cities"]}

    updates = []
    if attempt_update is not None:
        updates.append(_normalize_attempt_update(attempt_update))
    if attempt_updates:
        for raw_u in attempt_updates:
            updates.append(_normalize_attempt_update(raw_u))

    for upd in updates:
        if upd["cityId"] not in valid_cities:
            raise ValueError(f"unknown cityId: {upd['cityId']!r}")

    extra_sessions = [_validate_session_key(s, "add_session") for s in (add_sessions or ())]

    # Union of: data sessions, planned sessions, previously generated sessions,
    # explicitly added sessions, and sessions targeted by attempt updates.
    session_set = set(index["counts"]["bySessionKey"].keys())
    session_set.update(planned_sessions)
    session_set.update(
        sk for (_, sk) in existing_cells.keys()
        if isinstance(sk, str) and SESSION_KEY_RE.match(sk)
    )
    session_set.update(extra_sessions)
    session_set.update(upd["sessionKey"] for upd in updates)
    sessions = sorted(session_set)
    latest_data_session = max(index["counts"]["bySessionKey"]) if index["counts"]["bySessionKey"] else (sessions[-1] if sessions else None)

    updates_by_key = collections.defaultdict(list)
    for upd in updates:
        updates_by_key[(upd["cityId"], upd["sessionKey"])].append(upd)

    cells = []
    for city in index["cities"]:
        city_id = city["cityId"]
        for session in sessions:
            key = (city_id, session)
            prev = existing_cells.get(key, {})
            sub = [i for i in items
                   if i["cityId"] == city_id
                   and i["sessionKey"] == session]
            by_status = dict(collections.Counter(i["status"] for i in sub))
            closed = sum(1 for i in sub if i.get("closed"))
            unconfirmed = len(sub) - by_status.get("confirmed", 0) - closed
            gap_state, gap_is_wildcard = find_known_gap_entry(known_gaps, city_id, session)

            # Preserve attempt-tracking fields when present.
            population_count = prev.get("populationCount")
            prev_fetched = prev.get("fetchedCount")
            if isinstance(prev_fetched, int) and not isinstance(prev_fetched, bool) and prev_fetched >= 0:
                fetched_count = max(prev_fetched, len(sub))
            else:
                fetched_count = len(sub)
            last_checked_at = prev.get("lastCheckedAt") or index["updatedAt"]
            attempts = prev.get("attempts")
            if not isinstance(attempts, int) or isinstance(attempts, bool) or attempts < 0:
                attempts = 1 if len(sub) > 0 else 0
            fetch_error = prev.get("fetchError")
            next_check_at = prev.get("nextCheckAt")
            confirmed_zero = prev.get("state") == "confirmed_zero"
            last_attempt_key = prev.get("lastAttemptKey")
            explicit_next_check = False

            # Apply any attempt updates targeting this cell (idempotent per attempt key).
            for upd in updates_by_key.get(key, ()):
                attempt_key = _compute_attempt_key(upd)
                is_duplicate = (last_attempt_key == attempt_key)
                if not is_duplicate:
                    attempts += 1
                    last_attempt_key = attempt_key
                if upd["checkedAt"]:
                    last_checked_at = upd["checkedAt"]
                if upd["population"] is not None:
                    population_count = int(upd["population"])
                    if population_count < 0:
                        raise ValueError(f"population must be non-negative for {city_id}/{session}: {population_count}")
                if upd["fetched"] is not None:
                    new_fetched = int(upd["fetched"])
                    if new_fetched < len(sub):
                        raise ValueError(
                            f"fetched ({new_fetched}) < adopted ({len(sub)}) for {city_id}/{session}"
                        )
                    fetched_count = new_fetched
                else:
                    fetched_count = max(fetched_count, len(sub))
                if population_count is not None and fetched_count > population_count:
                    raise ValueError(
                        f"population ({population_count}) < fetched ({fetched_count}) for {city_id}/{session}"
                    )
                if upd["clearError"]:
                    fetch_error = None
                if upd["fetchError"] is not None:
                    fetch_error = {
                        "occurredAt": last_checked_at,
                        "code": upd["errorCode"] or "FETCH_ERROR",
                        "message": upd["fetchError"],
                        "url": upd["errorUrl"],
                    }
                if upd["confirmedZero"] is not None:
                    confirmed_zero = bool(upd["confirmedZero"])
                if upd["nextCheck"] is not None:
                    next_check_at = upd["nextCheck"]
                    explicit_next_check = True
                elif fetch_error is not None:
                    next_check_at = default_next_check_at(
                        city_id,
                        last_checked_at,
                        maintenance_windows=maintenance_windows,
                        holiday_windows=holiday_windows,
                    )

            # Final consistency guard even without explicit update
            if fetched_count < len(sub):
                fetched_count = len(sub)

            # Shift preserved nextCheckAt out of active holiday windows (idempotent)
            if next_check_at and not explicit_next_check and holiday_windows:
                try:
                    nc_date = datetime.date.fromisoformat(next_check_at)
                    shifted_nc = shift_date_if_in_holiday_window(nc_date, holiday_windows)
                    if shifted_nc != nc_date:
                        next_check_at = shifted_nc.isoformat()
                except ValueError:
                    pass

            # Determine cell state: never clear fetch_error silently and never
            # mark complete without verified populationCount >= fetchedCount.
            if fetch_error is not None:
                state = "fetch_error"
                if not next_check_at:
                    next_check_at = default_next_check_at(
                        city_id,
                        last_checked_at,
                        maintenance_windows=maintenance_windows,
                        holiday_windows=holiday_windows,
                    )
            elif not sub:
                if confirmed_zero and (population_count is None or population_count == 0):
                    state = "confirmed_zero"
                    if not explicit_next_check:
                        next_check_at = None
                elif population_count is not None and population_count > 0:
                    state = "partial"
                    if not next_check_at:
                        next_check_at = default_next_check_at(
                            city_id,
                            last_checked_at,
                            maintenance_windows=maintenance_windows,
                            holiday_windows=holiday_windows,
                        )
                else:
                    state = "not_attempted"
                    if not next_check_at:
                        next_check_at = default_next_check_at(
                            city_id,
                            last_checked_at,
                            maintenance_windows=maintenance_windows,
                            holiday_windows=holiday_windows,
                        )
            elif unconfirmed == 0:
                if population_count is None:
                    state = "complete_unverified_population"
                    if not explicit_next_check:
                        next_check_at = None
                elif fetched_count < population_count:
                    state = "partial"
                    if not next_check_at:
                        next_check_at = default_next_check_at(
                            city_id,
                            last_checked_at,
                            maintenance_windows=maintenance_windows,
                            holiday_windows=holiday_windows,
                        )
                else:
                    state = "complete"
                    if not explicit_next_check:
                        next_check_at = None
            elif gap_state:
                # A-09: if only a wildcard pending_publication matched and cell has mixed confirmed+unconfirmed, prefer partial
                if (
                    gap_is_wildcard
                    and gap_state == "pending_publication"
                    and by_status.get("confirmed", 0) >= 1
                    and unconfirmed >= 1
                ):
                    state = "partial"
                else:
                    state = gap_state
                if not next_check_at:
                    next_check_at = default_next_check_at(
                        city_id,
                        last_checked_at,
                        maintenance_windows=maintenance_windows,
                        holiday_windows=holiday_windows,
                    )
            elif session == latest_data_session:
                state = "pending_publication"
                if not next_check_at:
                    next_check_at = default_next_check_at(
                        city_id,
                        last_checked_at,
                        maintenance_windows=maintenance_windows,
                        holiday_windows=holiday_windows,
                    )
            else:
                state = "partial"
                if not next_check_at:
                    next_check_at = default_next_check_at(
                        city_id,
                        last_checked_at,
                        maintenance_windows=maintenance_windows,
                        holiday_windows=holiday_windows,
                    )

            cells.append({
                "cityId": city_id,
                "name": city["name"],
                "sessionKey": session,
                "populationCount": population_count,
                "fetchedCount": fetched_count,
                "adopted": len(sub),
                "byStatus": by_status,
                "unconfirmed": unconfirmed,
                "closedWithdrawn": closed,
                "state": state,
                "lastCheckedAt": last_checked_at,
                "nextCheckAt": next_check_at,
                "attempts": attempts,
                "fetchError": fetch_error,
                "lastAttemptKey": last_attempt_key,
            })

    layers_summary, all_dates = _build_all_layer_summaries(root, index["cities"], index, cells)
    ledger = {
        "schemaVersion": 3,
        "updatedAt": max(all_dates) if all_dates else index["updatedAt"],
        "layer": "all",
        "states": STATES,
        "layers": layers_summary,
        "cells": cells,
        "totals": index["counts"],
    }
    return ledger


def _load_attempt_entries_from_file(path):
    data = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        if isinstance(data.get("attempts"), list):
            return data["attempts"]
        if data.get("cityId") and data.get("sessionKey"):
            return [data]
    raise ValueError(f"invalid attempt file format: {path}")


def _load_attempt_entries_from_dir(dir_path):
    dp = pathlib.Path(dir_path)
    if not dp.is_dir():
        raise ValueError(f"merge-attempts-dir is not a directory: {dir_path}")
    entries = []
    for fp in sorted(dp.glob("*.json")):
        entries.extend(_load_attempt_entries_from_file(fp))
    return entries


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Build/update state/collection-ledger.json")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--record-attempt", action="store_true",
                        help="Record a patrol attempt for one cell")
    parser.add_argument("--city", help="Target cityId (required with --record-attempt)")
    parser.add_argument("--session", help="Target sessionKey YYYY-MM (required with --record-attempt)")
    parser.add_argument("--population", type=int, help="Official list total count")
    parser.add_argument("--fetched", type=int, help="Fetched items count")
    parser.add_argument("--checked-at", help="ISO date of this attempt (YYYY-MM-DD)")
    parser.add_argument("--next-check", help="ISO date for next check (YYYY-MM-DD)")
    parser.add_argument("--fetch-error", help="Error message to record fetch_error state")
    parser.add_argument("--error-code", help="Error code for fetchError object")
    parser.add_argument("--error-url", help="URL where fetch error occurred")
    parser.add_argument("--clear-error", action="store_true", help="Clear prior fetchError")
    parser.add_argument("--confirmed-zero", action="store_true",
                        help="Mark an empty cell as confirmed_zero")
    parser.add_argument("--attempt-id", help="Explicit idempotency key for this attempt")
    parser.add_argument("--add-session", action="append", default=[],
                        help="Pre-generate cells for YYYY-MM session (repeatable)")
    parser.add_argument("--batch-attempts", help="JSON file with list of attempt updates")
    parser.add_argument("--merge-attempts-dir", help="Directory of per-city attempt JSON files")
    parser.add_argument("--no-holiday-shift", action="store_true",
                        help="Disable year-end/holiday window nextCheckAt shift")
    parser.add_argument("--check", action="store_true",
                        help="Verify state/collection-ledger.json is up to date without writing")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = pathlib.Path(args.root)
    attempt_updates = []

    if args.record_attempt:
        if not args.city or not args.session:
            print("--record-attempt requires --city and --session", file=sys.stderr)
            return 2
        attempt_updates.append({
            "cityId": args.city,
            "sessionKey": args.session,
            "population": args.population,
            "fetched": args.fetched,
            "checkedAt": args.checked_at,
            "nextCheck": args.next_check,
            "fetchError": args.fetch_error,
            "errorCode": args.error_code,
            "errorUrl": args.error_url,
            "clearError": args.clear_error,
            "confirmedZero": True if args.confirmed_zero else None,
            "attemptId": args.attempt_id,
        })

    if args.batch_attempts:
        attempt_updates.extend(_load_attempt_entries_from_file(args.batch_attempts))
    if args.merge_attempts_dir:
        attempt_updates.extend(_load_attempt_entries_from_dir(args.merge_attempts_dir))

    out = root / "state" / "collection-ledger.json"
    if args.check:
        try:
            ledger = build_ledger(
                root=root,
                attempt_updates=attempt_updates or None,
                add_sessions=args.add_session or None,
                apply_holiday_shift=not args.no_holiday_shift,
            )
        except (ValueError, json.JSONDecodeError, FileNotFoundError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1
        expected = json.dumps(ledger, ensure_ascii=False, indent=1) + "\n"
        current = out.read_text(encoding="utf-8") if out.exists() else None
        if current != expected:
            print(
                "FAIL state/collection-ledger.json is out of date (run python3 scripts/build_ledger.py)",
                file=sys.stderr,
            )
            return 1
        print(f"OK collection-ledger.json is up to date (cells={len(ledger['cells'])})")
        return 0

    try:
        with FileLock(out):
            ledger = build_ledger(
                root=root,
                attempt_updates=attempt_updates or None,
                add_sessions=args.add_session or None,
                apply_holiday_shift=not args.no_holiday_shift,
            )
            atomic_write_json(out, ledger, indent=1)
    except (ValueError, json.JSONDecodeError, FileNotFoundError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    summary = collections.Counter(c["state"] for c in ledger["cells"])
    print("ledger cells", len(ledger["cells"]), dict(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
