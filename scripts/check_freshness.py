#!/usr/bin/env python3
"""Report layers whose data is older than their patrol cadence.

Usage: python3 scripts/check_freshness.py [--today YYYY-MM-DD] [--strict]
Without --strict this only reports (exit 0); with --strict overdue layers
exit 1 so CI or a patrol run can surface them instead of silently ageing.
"""
import argparse
import datetime
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--today", default=datetime.date.today().isoformat())
    parser.add_argument("--strict", action="store_true")
    args = parser.parse_args()
    today = datetime.date.fromisoformat(args.today)

    sources = json.loads(
        (ROOT / "config" / "sources.json").read_text(encoding="utf-8"))
    manifest = json.loads(
        (ROOT / "data" / "manifest.json").read_text(encoding="utf-8"))
    overdue = []
    for name, layer in manifest["layers"].items():
        cadence = sources["layers"].get(name, {}).get("cadenceDays")
        updated = layer.get("updatedAt")
        if not cadence or not updated:
            print(f"{name}: updatedAt={updated} cadence=unknown")
            continue
        age = (today - datetime.date.fromisoformat(updated)).days
        state = "OVERDUE" if age > cadence else "ok"
        if age > cadence:
            overdue.append(name)
        print(f"{name}: updatedAt={updated} age={age}d "
              f"cadence={cadence}d {state}")
    if overdue:
        print("overdue:", ", ".join(overdue))
    return 1 if (args.strict and overdue) else 0


if __name__ == "__main__":
    raise SystemExit(main())
