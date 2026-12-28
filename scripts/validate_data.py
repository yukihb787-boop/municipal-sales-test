#!/usr/bin/env python3
"""Validate every public data layer against the manifest.

Fails (exit 1) when counts disagree, council ids duplicate, a council item
lacks a source URL, a status is outside the enum, or an internal field has
leaked into the public council files.
"""
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from build_council_data import INDEX_FIELDS, PUBLIC_FIELDS, STATUSES  # noqa: E402


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def main():
    errors = []
    manifest = load(ROOT / "data" / "manifest.json")
    for name in ["plans", "budgets", "bids", "proposals"]:
        data = load(ROOT / "data" / f"{name}.json")
        actual = len(data.get("items", []))
        declared = manifest["layers"][name]["count"]
        if actual != declared:
            errors.append(f"{name}: manifest {declared} != actual {actual}")

    index = load(ROOT / "data" / "council" / "index.json")
    items = index["items"]
    declared = manifest["layers"]["council"]["count"]
    if len(items) != declared:
        errors.append(f"council index: manifest {declared} != actual {len(items)}")
    if index["counts"]["total"] != len(items):
        errors.append("council index counts.total mismatch")
    ids = [i["id"] for i in items]
    if len(set(ids)) != len(ids):
        errors.append("duplicate council ids in index")
    for item in items:
        extra = set(item) - set(INDEX_FIELDS)
        if extra:
            errors.append(f"index {item['id']}: non-allowlisted fields {extra}")
            break
        if item["status"] not in STATUSES:
            errors.append(f"index {item['id']}: bad status {item['status']}")
            break

    detail_total = 0
    for city in index["cities"]:
        payload = load(ROOT / "data" / "council" / f"{city['cityId']}.json")
        detail_total += len(payload["items"])
        for item in payload["items"]:
            extra = set(item) - set(PUBLIC_FIELDS)
            if extra:
                errors.append(
                    f"{city['cityId']} {item['id']}: leaked fields {extra}")
                break
            if not item.get("officialUrl"):
                errors.append(f"{city['cityId']} {item['id']}: no officialUrl")
                break
    if detail_total != len(items):
        errors.append(f"council detail total {detail_total} != index {len(items)}")

    if errors:
        print("FAIL")
        for error in errors:
            print("-", error)
        return 1
    print(f"OK council={len(items)} "
          f"status={index['counts']['byStatus']} "
          f"sessions={index['counts']['bySessionKey']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
