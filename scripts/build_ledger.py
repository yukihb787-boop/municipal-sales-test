#!/usr/bin/env python3
"""Build the collection ledger from the public council data.

Every municipality x session cell exists explicitly with a state, so a
missing collection can never look like a confirmed zero:
  complete            all adopted items confirmed (or closed as withdrawn)
  partial             some items still provisional/unknown
  pending_publication answers not yet published (latest session)
  fetch_error / not_attempted / confirmed_zero  (set by patrol runs)

Known gaps that the data alone cannot express are recorded in
config/known-gaps.json with their recheck trigger.
"""
import collections
import json
import pathlib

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


def load_known_gaps(root=ROOT):
    path = pathlib.Path(root) / "config" / "known-gaps.json"
    return json.loads(path.read_text(encoding="utf-8"))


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


def main():
    index = json.loads(
        (ROOT / "data" / "council" / "index.json").read_text(encoding="utf-8"))
    known_gaps = load_known_gaps(ROOT)
    items = index["items"]
    sessions = sorted(index["counts"]["bySessionKey"])
    latest = sessions[-1]
    cells = []
    for city in index["cities"]:
        for session in sessions:
            sub = [i for i in items
                   if i["cityId"] == city["cityId"]
                   and i["sessionKey"] == session]
            by_status = dict(collections.Counter(i["status"] for i in sub))
            closed = sum(1 for i in sub if i.get("closed"))
            unconfirmed = (len(sub) - by_status.get("confirmed", 0) - closed)
            gap_state = find_known_gap_state(known_gaps, city["cityId"], session)
            if not sub:
                state = "not_attempted"
            elif unconfirmed == 0:
                state = "complete"
            elif gap_state:
                state = gap_state
            elif session == latest:
                state = "pending_publication"
            else:
                state = "partial"
            cells.append({
                "cityId": city["cityId"],
                "name": city["name"],
                "sessionKey": session,
                "adopted": len(sub),
                "byStatus": by_status,
                "unconfirmed": unconfirmed,
                "closedWithdrawn": closed,
                "state": state,
                "lastCheckedAt": index["updatedAt"],
            })
    ledger = {
        "updatedAt": index["updatedAt"],
        "layer": "council",
        "states": STATES,
        "cells": cells,
        "knownGaps": known_gaps,
        "totals": index["counts"],
    }
    out = ROOT / "state" / "collection-ledger.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(ledger, ensure_ascii=False, indent=1) + "\n",
                   encoding="utf-8")
    summary = collections.Counter(c["state"] for c in cells)
    print("ledger cells", len(cells), dict(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
