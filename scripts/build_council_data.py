#!/usr/bin/env python3
"""Build the public council data layer from the internal council dataset.

Public output is produced through an allowlist: only the fields named in
PUBLIC_FIELDS / INDEX_FIELDS are copied. Internal fields such as
``inferences`` or ``contentHash`` can therefore never leak into the site,
even if the source dataset gains new internal fields later.

Usage:
    python3 scripts/build_council_data.py <source council json>

Outputs (relative to the repository root):
    data/council/index.json       slim search index for all municipalities
    data/council/<cityId>.json    full public detail, one file per city
    data/manifest.json            regenerated with real counts for all layers
"""
import collections
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

CITIES = [
    ("kasukabe", "春日部市"),
    ("ageo", "上尾市"),
    ("iruma", "入間市"),
    ("tokorozawa", "所沢市"),
    ("hanno", "飯能市"),
    ("sayama", "狭山市"),
    ("tsurugashima", "鶴ヶ島市"),
    ("hidaka", "日高市"),
    ("kawajima", "川島町"),
]
CITY_NAMES = dict(CITIES)

# Fields that may appear on the public site (official facts + summaries).
PUBLIC_FIELDS = [
    "id", "cityId", "meetingDate", "session", "sessionKey", "category",
    "theme", "questionSummary", "answerSummary", "answererRole", "stance",
    "progress", "progressBucket", "pascoFields", "facts", "unknowns", "closed",
    "officialUrl", "sources", "sourceTitle", "retrievedAt", "status",
]
# Slim subset loaded up front for cross-city search.
INDEX_FIELDS = [
    "id", "cityId", "meetingDate", "session", "sessionKey", "theme",
    "questionSummary", "answerSummary", "progress", "progressBucket",
    "pascoFields", "status", "closed",
]

STATUSES = {"confirmed", "provisional", "unknown"}

# progress (21 source variants) -> filter bucket. Display keeps the original.
PROGRESS_BUCKETS = {
    "未確認": "未確認",
    "検討": "検討",
    "検討中": "検討",
    "検討段階": "検討",
    "協議": "検討",
    "協議中": "検討",
    "動向注視": "検討",
    "要望継続": "検討",
    "推進": "推進・進行",
    "進行中": "推進・進行",
    "実施中": "推進・進行",
    "継続": "推進・進行",
    "継続推進": "推進・進行",
    "段階的推進": "推進・進行",
    "試行": "推進・進行",
    "準備中": "推進・進行",
    "予算計上": "予算・発注",
    "発注中": "予算・発注",
    "見送り": "困難・見送り",
    "現時点では困難": "困難・見送り",
    "記載あり（市の姿勢参照）": "記載あり",
}


def session_keys(items):
    """Map (cityId, session) -> 'YYYY-MM' from the majority meeting month.

    Session labels vary per city (25 variants); meeting dates are the
    reliable anchor. Items without a meeting date inherit their group's key.
    """
    months = collections.defaultdict(collections.Counter)
    for item in items:
        if item.get("meetingDate"):
            months[(item["cityId"], item["session"])][item["meetingDate"][:7]] += 1
    keys = {}
    for group, counter in months.items():
        keys[group] = counter.most_common(1)[0][0]
    return keys


def convert(items):
    keys = session_keys(items)
    public = []
    for item in items:
        if item.get("status") not in STATUSES:
            raise ValueError(f"bad status: {item.get('id')} {item.get('status')}")
        if item.get("cityId") not in CITY_NAMES:
            raise ValueError(f"bad cityId: {item.get('id')} {item.get('cityId')}")
        if not item.get("officialUrl"):
            raise ValueError(f"missing officialUrl: {item.get('id')}")
        progress = item.get("progress") or "未確認"
        if progress not in PROGRESS_BUCKETS:
            raise ValueError(f"unmapped progress {progress!r} on {item.get('id')}")
        group = (item["cityId"], item["session"])
        if group not in keys:
            raise ValueError(f"cannot derive sessionKey for {group}")
        enriched = dict(item)
        enriched["sessionKey"] = keys[group]
        enriched["progressBucket"] = PROGRESS_BUCKETS[progress]
        # Withdrawn/cancelled questions have no answer to chase. Flag them
        # explicitly so they are not counted as unconfirmed work forever.
        text = (item.get("answerSummary") or "") + " ".join(
            item.get("unknowns") or [])
        enriched["closed"] = (
            "withdrawn"
            if any(k in text for k in
                   ("質問取り消し", "質問取り下げ", "質問取り止め",
                    "取り消したため", "取り下げのため", "取り止めたため"))
            else None)
        if enriched["closed"] == "withdrawn" and enriched.get("progress") == "記載あり（市の姿勢参照）":
            enriched["progress"] = "未確認"
            enriched["progressBucket"] = "未確認"
        public.append({field: enriched.get(field) for field in PUBLIC_FIELDS})
    # Newest first; undated items last within their session.
    public.sort(key=lambda i: (i["sessionKey"], i["meetingDate"] or "", i["id"]),
                reverse=True)
    return public


def counts(items):
    return {
        "total": len(items),
        "byStatus": dict(collections.Counter(i["status"] for i in items)),
        "byCity": {city: sum(1 for i in items if i["cityId"] == city)
                   for city, _ in CITIES},
        "bySessionKey": dict(sorted(
            collections.Counter(i["sessionKey"] for i in items).items())),
    }


def layer_count(name):
    data = json.loads((ROOT / "data" / f"{name}.json").read_text(encoding="utf-8"))
    return data.get("updatedAt"), len(data.get("items", []))


def main(argv):
    if len(argv) != 2:
        print(__doc__)
        return 2
    source = json.loads(pathlib.Path(argv[1]).read_text(encoding="utf-8"))
    items = source["items"]
    public = convert(items)
    if len(public) != len(items):
        raise ValueError("count mismatch after conversion")
    ids = [i["id"] for i in public]
    if len(set(ids)) != len(ids):
        raise ValueError("duplicate council ids")

    out_dir = ROOT / "data" / "council"
    out_dir.mkdir(parents=True, exist_ok=True)
    summary = counts(public)
    index = {
        "updatedAt": source.get("updatedAt"),
        "counts": summary,
        "cities": [{"cityId": c, "name": n} for c, n in CITIES],
        "items": [{field: item[field] for field in INDEX_FIELDS}
                  for item in public],
    }
    (out_dir / "index.json").write_text(
        json.dumps(index, ensure_ascii=False, indent=1) + "\n",
        encoding="utf-8")
    for city, name in CITIES:
        city_items = [i for i in public if i["cityId"] == city]
        payload = {
            "cityId": city,
            "name": name,
            "updatedAt": source.get("updatedAt"),
            "counts": counts(city_items),
            "items": city_items,
        }
        (out_dir / f"{city}.json").write_text(
            json.dumps(payload, ensure_ascii=False, indent=1) + "\n",
            encoding="utf-8")

    frequencies = {
        "plans": "年1回〜数年", "budgets": "年4回", "bids": "月2回",
        "proposals": "月1回・随時", "council": "定例会ごと",
    }
    layers = {}
    for name in ["plans", "budgets", "bids", "proposals"]:
        updated, count = layer_count(name)
        layers[name] = {"updatedAt": updated,
                        "frequency": frequencies[name], "count": count}
    layers["council"] = {
        "updatedAt": source.get("updatedAt"),
        "frequency": frequencies["council"],
        "count": len(public),
        "byStatus": summary["byStatus"],
        "byCity": summary["byCity"],
        "bySessionKey": summary["bySessionKey"],
    }
    manifest = {
        "version": "3.0.0",
        "generatedAt": source.get("updatedAt"),
        "layers": layers,
    }
    (ROOT / "data" / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=1) + "\n",
        encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
