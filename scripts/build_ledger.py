#!/usr/bin/env python3
"""Build the collection ledger from the public council data.

Every municipality x session cell exists explicitly with a state, so a
missing collection can never look like a confirmed zero:
  complete            all adopted items confirmed (or closed as withdrawn)
  partial             some items still provisional/unknown
  pending_publication answers not yet published (latest session)
  fetch_error / not_attempted / confirmed_zero  (set by patrol runs)

Known gaps that the data alone cannot express are recorded in KNOWN_GAPS
with their recheck trigger.
"""
import collections
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent

KNOWN_GAPS = [
    {
        "cityId": "sayama", "sessionKey": "2026-09", "items": 8,
        "state": "pending_publication",
        "reason": "会議録システム（VOICES/Web）に2026年9月分が未掲載（2026-12-27確認）",
        "recheck": "掲載後に答弁本文を確認する",
    },
    {
        "cityId": "*", "sessionKey": "2026-12", "items": None,
        "state": "pending_publication",
        "reason": "2026年12月定例会は答弁未公表・未到達が大半",
        "recheck": "会議録公表後に自治体ごとに確定させる",
    },
    {
        "cityId": "tokorozawa", "sessionKey": None, "items": 2,
        "state": "complete",
        "reason": "質問取り止め2件は答弁なしとして確定済み。追跡不要",
        "recheck": None,
    },
    {
        "cityId": "ageo", "sessionKey": None, "items": 2,
        "state": "complete",
        "reason": "質問取り消し・取り下げ2件は答弁なしとして確定済み。追跡不要",
        "recheck": None,
    },
]


def main():
    index = json.loads(
        (ROOT / "data" / "council" / "index.json").read_text(encoding="utf-8"))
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
            if not sub:
                state = "not_attempted"
            elif unconfirmed == 0:
                state = "complete"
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
        "states": ["complete", "partial", "pending_publication",
                   "fetch_error", "not_attempted", "confirmed_zero"],
        "cells": cells,
        "knownGaps": KNOWN_GAPS,
        "totals": index["counts"],
    }
    out = ROOT / "state" / "collection-ledger.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(ledger, ensure_ascii=False, indent=1),
                   encoding="utf-8")
    summary = collections.Counter(c["state"] for c in cells)
    print("ledger cells", len(cells), dict(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
