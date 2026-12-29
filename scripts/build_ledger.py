#!/usr/bin/env python3
"""Build and maintain the collection ledger from the public council data.

Every municipality x session cell exists explicitly with a state, so a
missing collection can never look like a confirmed zero:
  complete            all adopted items confirmed (or closed as withdrawn)
  partial             some items still provisional/unknown
  pending_publication answers not yet published (latest session)
  fetch_error         latest patrol attempt failed (preserves prior data)
  not_attempted       no items collected yet
  confirmed_zero      explicitly verified zero items in official source

In addition to status counts derived from data/council/index.json, each cell
retains patrol/attempt-tracking fields across rebuilds:
  populationCount     official list total (null when not yet confirmed)
  fetchedCount        number of items fetched in the latest run
  lastCheckedAt       ISO date of last check/attempt
  nextCheckAt         ISO date for next check (null when complete/confirmed_zero)
  attempts            cumulative patrol/fetch attempt count
  fetchError          null or {occurredAt, code, message, url}

Known gaps that the data alone cannot express are recorded in
config/known-gaps.json with their recheck trigger.
"""
import argparse
import collections
import datetime
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
KNOWN_GAPS_PATH = ROOT / "config" / "known-gaps.json"
STATES = [
    "complete",
    "partial",
    "pending_publication",
    "fetch_error",
    "not_attempted",
    "confirmed_zero",
]
# Known scheduled maintenance windows where default nextCheckAt should shift.
MAINTENANCE_WINDOWS = {
    "ageo": (
        datetime.date(2026, 12, 29),
        datetime.date(2027, 1, 4),
        datetime.date(2027, 1, 5),
    ),
}
DEFAULT_RECHECK_DAYS = 7


def load_known_gaps(root=ROOT):
    path = pathlib.Path(root) / "config" / "known-gaps.json"
    return json.loads(path.read_text(encoding="utf-8"))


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


def find_known_gap_state(known_gaps, city_id, session_key):
    valid_states = set(STATES)
    exact = next(
        (g for g in known_gaps
         if g.get("cityId") == city_id and g.get("sessionKey") == session_key),
        None,
    )
    if exact and exact.get("state") in valid_states:
        return exact["state"]
    wildcard = next(
        (g for g in known_gaps
         if g.get("cityId") == "*" and g.get("sessionKey") == session_key),
        None,
    )
    if wildcard and wildcard.get("state") in valid_states:
        return wildcard["state"]
    return None


def default_next_check_at(city_id, last_checked_str):
    base = datetime.date.fromisoformat(last_checked_str)
    candidate = base + datetime.timedelta(days=DEFAULT_RECHECK_DAYS)
    window = MAINTENANCE_WINDOWS.get(city_id)
    if window:
        start, end, resume = window
        if start <= candidate <= end:
            candidate = resume
    return candidate.isoformat()


def _parse_iso_date(value, label):
    if value is None:
        return None
    try:
        return datetime.date.fromisoformat(value).isoformat()
    except ValueError as exc:
        raise ValueError(f"invalid ISO date for {label}: {value!r}") from exc


def build_ledger(root=ROOT, attempt_update=None):
    root = pathlib.Path(root)
    index = json.loads(
        (root / "data" / "council" / "index.json").read_text(encoding="utf-8"))
    known_gaps = load_known_gaps(root)
    existing_cells = load_existing_ledger(root)
    items = index["items"]
    sessions = sorted(index["counts"]["bySessionKey"])
    latest = sessions[-1]

    if attempt_update:
        target_key = (attempt_update["cityId"], attempt_update["sessionKey"])
        valid_cities = {c["cityId"] for c in index["cities"]}
        if target_key[0] not in valid_cities:
            raise ValueError(f"unknown cityId: {target_key[0]!r}")
        if target_key[1] not in sessions:
            raise ValueError(f"unknown sessionKey: {target_key[1]!r}")
    else:
        target_key = None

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
            gap_state = find_known_gap_state(known_gaps, city_id, session)

            # Preserve attempt-tracking fields when present.
            population_count = prev.get("populationCount")
            fetched_count = prev.get("fetchedCount")
            if not isinstance(fetched_count, int) or isinstance(fetched_count, bool):
                fetched_count = len(sub)
            last_checked_at = prev.get("lastCheckedAt") or index["updatedAt"]
            attempts = prev.get("attempts")
            if not isinstance(attempts, int) or isinstance(attempts, bool):
                attempts = 1 if len(sub) > 0 else 0
            fetch_error = prev.get("fetchError")
            next_check_at = prev.get("nextCheckAt")
            confirmed_zero = prev.get("state") == "confirmed_zero"

            # Apply explicit single-cell attempt update if requested.
            if target_key == key:
                attempts += 1
                if attempt_update.get("checkedAt"):
                    last_checked_at = _parse_iso_date(
                        attempt_update["checkedAt"], "checkedAt")
                if attempt_update.get("population") is not None:
                    population_count = int(attempt_update["population"])
                if attempt_update.get("fetched") is not None:
                    fetched_count = int(attempt_update["fetched"])
                if attempt_update.get("clearError"):
                    fetch_error = None
                if attempt_update.get("fetchError") is not None:
                    fetch_error = {
                        "occurredAt": last_checked_at,
                        "code": attempt_update.get("errorCode") or "FETCH_ERROR",
                        "message": attempt_update["fetchError"],
                        "url": attempt_update.get("errorUrl"),
                    }
                if attempt_update.get("confirmedZero") is not None:
                    confirmed_zero = bool(attempt_update["confirmedZero"])
                if attempt_update.get("nextCheck") is not None:
                    next_check_at = _parse_iso_date(
                        attempt_update["nextCheck"], "nextCheck")
                elif fetch_error is not None:
                    next_check_at = default_next_check_at(city_id, last_checked_at)

            # Determine cell state (never drop fetch_error silently).
            if len(sub) > 0 and unconfirmed == 0:
                state = "complete"
                next_check_at = None
                fetch_error = None
            elif fetch_error is not None:
                state = "fetch_error"
                if not next_check_at:
                    next_check_at = default_next_check_at(city_id, last_checked_at)
            elif not sub:
                if confirmed_zero:
                    state = "confirmed_zero"
                    next_check_at = None
                else:
                    state = "not_attempted"
                    if not next_check_at:
                        next_check_at = default_next_check_at(city_id, last_checked_at)
            elif gap_state:
                state = gap_state
                if not next_check_at:
                    next_check_at = default_next_check_at(city_id, last_checked_at)
            elif session == latest:
                state = "pending_publication"
                if not next_check_at:
                    next_check_at = default_next_check_at(city_id, last_checked_at)
            else:
                state = "partial"
                if not next_check_at:
                    next_check_at = default_next_check_at(city_id, last_checked_at)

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
            })

    ledger = {
        "schemaVersion": 2,
        "updatedAt": index["updatedAt"],
        "layer": "council",
        "states": STATES,
        "cells": cells,
        "knownGaps": known_gaps,
        "totals": index["counts"],
    }
    return ledger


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
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = pathlib.Path(args.root)
    attempt_update = None
    if args.record_attempt:
        if not args.city or not args.session:
            print("--record-attempt requires --city and --session", file=sys.stderr)
            return 2
        attempt_update = {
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
        }
    ledger = build_ledger(root=root, attempt_update=attempt_update)
    out = root / "state" / "collection-ledger.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(ledger, ensure_ascii=False, indent=1) + "\n",
                   encoding="utf-8")
    summary = collections.Counter(c["state"] for c in ledger["cells"])
    print("ledger cells", len(ledger["cells"]), dict(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
