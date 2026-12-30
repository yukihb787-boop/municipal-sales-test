#!/usr/bin/env python3
"""Generate a Markdown or JSON diff report comparing two snapshots of repository data.

Covers all data layers (plans, budgets, bids, proposals, council incl. per-city
detail files, ledger, product_keywords, review_queue, manifest), detects state
transitions AND content-level field changes (amounts, URLs, answers, keywords,
etc.), and flags duplicate keys and count/confirmed regressions.

Supports comparing:
  - Git ref vs worktree (default: --base HEAD --target WORKTREE)
  - Git ref vs Git ref (e.g. --base main --target HEAD)
  - Directory vs directory (--before-dir <dir> --after-dir <dir>)

Usage:
    python3 scripts/diff_report.py [--base HEAD] [--target WORKTREE]
        [--format markdown|json] [--output path] [--max-items 50]
    python3 scripts/diff_report.py --before-dir dirA --after-dir dirB
        [--format markdown|json] [--output path] [--max-items 50]
"""
import argparse
import collections
import datetime
import hashlib
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from app_meta import PLAN_KEYS as PLAN_SECTIONS  # noqa: E402
from atomic_io import atomic_write_text  # noqa: E402
from bids_loader import load_bids_from_git, load_bids_merged  # noqa: E402

TARGET_FILES = {
    "plans": "data/plans.json",
    "budgets": "data/budgets.json",
    "bids": "data/bids.json",
    "proposals": "data/proposals.json",
    "council": "data/council/index.json",
    "ledger": "state/collection-ledger.json",
    "product_keywords": "config/product-keywords.json",
    "review_queue": "state/proposal-review-queue.json",
    "manifest": "data/manifest.json",
}

DIFF_LAYERS = (
    "plans",
    "budgets",
    "bids",
    "proposals",
    "council",
    "ledger",
    "product_keywords",
    "review_queue",
)

PLAN_SECTION_FIELDS = ("title", "summary", "url", "pdfUrl", "status", "keyPillars", "retrievedAt", "verificationNote")
BUDGET_TRACK_FIELDS = ("fiscalYear", "status", "amount", "title", "officialUrl", "updatedAt", "sources", "archives")
BID_TRACK_FIELDS = (
    "amount", "winner", "officialUrl", "sources", "openDate", "title", "priceBasis",
    "verificationStatus", "directLinkStatus", "contractStatus", "amountBasis",
)
COUNCIL_TRACK_FIELDS = (
    "status", "theme", "answerSummary", "questionSummary", "answererRole",
    "officialUrl", "sources", "facts", "unknowns", "stance", "progress",
    "pascoFields", "meetingDate", "closed",
)
PROPOSAL_TRACK_FIELDS = (
    "aiState", "isAlreadyOrdered", "title", "summary30", "confidence", "officialUrl",
    "planSources", "evidenceRefs", "whyNow", "policyBasis", "checkQuestions",
    "lastVerifiedAt",
)
PK_TRACK_FIELDS = ("name", "priority", "officialListed", "categories", "keywords", "sourceId", "source")
RQ_TRACK_FIELDS = ("status", "priority", "orderedRisk", "reason", "resolutionNote")


def _canon_hash(obj):
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]


def _fmt_val(val, limit=60):
    if val is None:
        return "(未設定)"
    if isinstance(val, (dict, list)):
        text = json.dumps(val, ensure_ascii=False, sort_keys=True)
    else:
        text = str(val)
    text = text.replace("\n", " ").strip()
    if len(text) > limit:
        return text[:limit - 1] + "…"
    return text


def _read_json_if_exists(path):
    p = pathlib.Path(path)
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def _read_json_from_git(ref, rel_path, repo_root):
    res = subprocess.run(
        ["git", "show", f"{ref}:{rel_path}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return None
    return json.loads(res.stdout)


def load_snapshot_from_dir(root_dir):
    root = pathlib.Path(root_dir)
    snap = {}
    for key, rel in TARGET_FILES.items():
        if key == "bids":
            snap[key] = load_bids_merged(root)
        else:
            snap[key] = _read_json_if_exists(root / rel)
    details = {}
    ci = snap.get("council")
    if isinstance(ci, dict):
        for city in ci.get("cities") or []:
            cid = city.get("cityId") if isinstance(city, dict) else None
            if cid:
                det = _read_json_if_exists(root / f"data/council/{cid}.json")
                if isinstance(det, dict):
                    details[cid] = det
    snap["council_details"] = details
    return snap


def load_snapshot_from_git(ref, repo_root=ROOT):
    snap = {}
    for key, rel in TARGET_FILES.items():
        if key == "bids":
            snap[key] = load_bids_from_git(ref, repo_root)
        else:
            snap[key] = _read_json_from_git(ref, rel, repo_root)
    details = {}
    ci = snap.get("council")
    if isinstance(ci, dict):
        for city in ci.get("cities") or []:
            cid = city.get("cityId") if isinstance(city, dict) else None
            if cid:
                det = _read_json_from_git(ref, f"data/council/{cid}.json", repo_root)
                if isinstance(det, dict):
                    details[cid] = det
    snap["council_details"] = details
    return snap


def _item_key(layer, item):
    if layer in ("plans", "budgets"):
        return str(item.get("cityId") or "")
    if layer == "bids":
        return str(item.get("recordKey") or item.get("controlNo") or item.get("title") or "")
    if layer in ("proposals", "council", "product_keywords"):
        return str(item.get("id") or "")
    if layer == "review_queue":
        return str(item.get("queueId") or "")
    if layer == "ledger":
        return f"{item.get('cityId')}/{item.get('sessionKey')}"
    return str(item.get("id") or "")


def _item_label(layer, item):
    if layer in ("plans", "budgets"):
        return str(item.get("title") or item.get("cityId") or "")
    if layer == "bids":
        return f"{item.get('cityId')}: {item.get('title') or item.get('controlNo') or ''}"
    if layer == "proposals":
        return f"{item.get('cityId')}: {item.get('title') or ''}"
    if layer == "council":
        return f"{item.get('cityId')}/{item.get('sessionKey')}: {item.get('theme') or ''}"
    if layer == "ledger":
        return f"{item.get('name') or item.get('cityId')} {item.get('sessionKey')}"
    if layer == "product_keywords":
        return f"{item.get('name') or item.get('id') or ''} ({item.get('priority') or '-'})"
    if layer == "review_queue":
        return f"{item.get('proposalId') or item.get('cityId') or ''}: {item.get('trigger') or ''}"
    return _item_key(layer, item)


def _extract_council_merged_entries(snapshot):
    """Merge council index items with detail items while preserving index-only edits."""
    idx_payload = snapshot.get("council")
    if not isinstance(idx_payload, dict):
        return []
    idx_items = idx_payload.get("items") if isinstance(idx_payload.get("items"), list) else []
    detail_map = {}
    for det_payload in (snapshot.get("council_details") or {}).values():
        if not isinstance(det_payload, dict):
            continue
        for dit in det_payload.get("items") or []:
            if isinstance(dit, dict) and dit.get("id"):
                detail_map[dit["id"]] = dit

    merged = []
    for it in idx_items:
        if not isinstance(it, dict):
            continue
        iid = it.get("id")
        dit = detail_map.get(iid) if iid else None
        if not isinstance(dit, dict):
            merged.append(it)
            continue
        # Start with detail fields, overlay index fields (so index-only edits still show up),
        # and store _detailSharedDiff for any shared field that diverges from index.
        row = dict(dit)
        row.update(it)
        detail_shared = {}
        for k, dv in dit.items():
            if k in it and it[k] != dv:
                detail_shared[k] = dv
        if detail_shared:
            row["_detailOverrides"] = detail_shared
        merged.append(row)
    return merged


def _extract_entries(layer, snapshot):
    if layer == "council":
        return _extract_council_merged_entries(snapshot)
    payload = snapshot.get(layer)
    if not isinstance(payload, dict):
        return []
    if layer == "ledger":
        return payload.get("cells") if isinstance(payload.get("cells"), list) else []
    return payload.get("items") if isinstance(payload.get("items"), list) else []


def _extract_states(layer, item):
    if layer == "council":
        return {"status": item.get("status")}
    if layer == "proposals":
        conf = item.get("confidence") if isinstance(item.get("confidence"), dict) else {}
        return {
            "aiState": item.get("aiState"),
            "confidence.level": conf.get("level"),
        }
    if layer == "budgets":
        return {
            "status": item.get("status"),
            "fiscalYear": item.get("fiscalYear"),
        }
    if layer == "plans":
        mp = item.get("mayorPolicy") if isinstance(item.get("mayorPolicy"), dict) else {}
        cp = item.get("comprehensivePlan") if isinstance(item.get("comprehensivePlan"), dict) else {}
        dx = item.get("dxPlan") if isinstance(item.get("dxPlan"), dict) else {}
        return {
            "mayorPolicy.status": mp.get("status"),
            "comprehensivePlan.pdfUrl": cp.get("pdfUrl"),
            "dxPlan.pdfUrl": dx.get("pdfUrl"),
            "mayorPolicy.pdfUrl": mp.get("pdfUrl"),
        }
    if layer == "bids":
        return {
            "verificationStatus": item.get("verificationStatus"),
            "directLinkStatus": item.get("directLinkStatus"),
            "contractStatus": item.get("contractStatus"),
            "amountBasis": item.get("amountBasis"),
        }
    if layer == "ledger":
        return {"state": item.get("state")}
    if layer == "product_keywords":
        return {
            "priority": item.get("priority"),
            "officialListed": item.get("officialListed"),
        }
    if layer == "review_queue":
        return {
            "status": item.get("status"),
            "priority": item.get("priority"),
        }
    return {}


def _budget_subitem_key(it):
    if isinstance(it, dict) and isinstance(it.get("id"), str) and it["id"].strip():
        return it["id"].strip()
    return str((it or {}).get("name") or "")


def _detect_content_changes(layer, before_item, after_item):
    """Return (changed_fields, highlights) if canonical content differs."""
    if _canon_hash(before_item) == _canon_hash(after_item):
        return [], []

    changed_fields = []
    highlights = []

    if layer == "plans":
        for sec in PLAN_SECTIONS:
            bs = before_item.get(sec)
            as_ = after_item.get(sec)
            if bs == as_:
                continue
            if not isinstance(bs, dict) or not isinstance(as_, dict):
                changed_fields.append(sec)
                highlights.append(f"{sec}: {_fmt_val(bs)} -> {_fmt_val(as_)}")
                continue
            for fk in PLAN_SECTION_FIELDS:
                if bs.get(fk) != as_.get(fk):
                    fname = f"{sec}.{fk}"
                    changed_fields.append(fname)
                    highlights.append(f"{fname}: {_fmt_val(bs.get(fk))} -> {_fmt_val(as_.get(fk))}")
        if before_item.get("officialUrl") != after_item.get("officialUrl"):
            changed_fields.append("officialUrl")
            highlights.append(f"officialUrl: {_fmt_val(before_item.get('officialUrl'))} -> {_fmt_val(after_item.get('officialUrl'))}")

    elif layer == "budgets":
        for fk in BUDGET_TRACK_FIELDS:
            if before_item.get(fk) != after_item.get(fk):
                changed_fields.append(fk)
                if fk in ("sources", "archives"):
                    highlights.append(f"{fk}: {len(before_item.get(fk) or [])} -> {len(after_item.get(fk) or [])}")
                else:
                    highlights.append(f"{fk}: {_fmt_val(before_item.get(fk))} -> {_fmt_val(after_item.get(fk))}")
        b_sub = {_budget_subitem_key(x): x for x in (before_item.get("items") or []) if isinstance(x, dict) and _budget_subitem_key(x)}
        a_sub = {_budget_subitem_key(x): x for x in (after_item.get("items") or []) if isinstance(x, dict) and _budget_subitem_key(x)}
        for k in sorted(set(a_sub) - set(b_sub)):
            changed_fields.append(f"items+{k}")
            highlights.append(f"items追加 {k}: {_fmt_val(a_sub[k].get('amount'))}")
        for k in sorted(set(b_sub) - set(a_sub)):
            changed_fields.append(f"items-{k}")
            highlights.append(f"items削除 {k}")
        for k in sorted(set(b_sub) & set(a_sub)):
            if _canon_hash(b_sub[k]) != _canon_hash(a_sub[k]):
                changed_fields.append(f"items.{k}")
                bi, ai = b_sub[k], a_sub[k]
                if bi.get("amount") != ai.get("amount"):
                    highlights.append(f"items.{k}.amount: {_fmt_val(bi.get('amount'))} -> {_fmt_val(ai.get('amount'))}")
                elif bi.get("sourceUrl") != ai.get("sourceUrl"):
                    highlights.append(f"items.{k}.sourceUrl: {_fmt_val(bi.get('sourceUrl'))} -> {_fmt_val(ai.get('sourceUrl'))}")
                elif bi.get("name") != ai.get("name"):
                    highlights.append(f"items.{k}.name: {_fmt_val(bi.get('name'))} -> {_fmt_val(ai.get('name'))}")
                else:
                    highlights.append(f"items.{k}: 更新")

    elif layer == "bids":
        for fk in BID_TRACK_FIELDS:
            if before_item.get(fk) != after_item.get(fk):
                changed_fields.append(fk)
                if fk == "sources":
                    highlights.append(f"sources: {len(before_item.get(fk) or [])} -> {len(after_item.get(fk) or [])}")
                else:
                    highlights.append(f"{fk}: {_fmt_val(before_item.get(fk))} -> {_fmt_val(after_item.get(fk))}")

    elif layer == "council":
        for fk in COUNCIL_TRACK_FIELDS:
            if before_item.get(fk) != after_item.get(fk):
                changed_fields.append(fk)
                if fk in ("sources", "facts", "unknowns"):
                    highlights.append(f"{fk}: {len(before_item.get(fk) or [])} -> {len(after_item.get(fk) or [])}")
                else:
                    highlights.append(f"{fk}: {_fmt_val(before_item.get(fk))} -> {_fmt_val(after_item.get(fk))}")
        # Also detect shared fields that changed ONLY inside detail JSON
        b_det = before_item.get("_detailOverrides") if isinstance(before_item.get("_detailOverrides"), dict) else {}
        a_det = after_item.get("_detailOverrides") if isinstance(after_item.get("_detailOverrides"), dict) else {}
        for fk in sorted(set(b_det) | set(a_det)):
            if b_det.get(fk) != a_det.get(fk):
                fname = f"detail.{fk}"
                changed_fields.append(fname)
                highlights.append(f"{fname}: {_fmt_val(b_det.get(fk))} -> {_fmt_val(a_det.get(fk))}")

    elif layer == "proposals":
        for fk in PROPOSAL_TRACK_FIELDS:
            if before_item.get(fk) != after_item.get(fk):
                changed_fields.append(fk)
                if fk in ("aiState", "isAlreadyOrdered", "officialUrl", "lastVerifiedAt", "title"):
                    highlights.append(f"{fk}: {_fmt_val(before_item.get(fk))} -> {_fmt_val(after_item.get(fk))}")
                elif fk == "confidence":
                    bc = (before_item.get("confidence") or {}).get("level") if isinstance(before_item.get("confidence"), dict) else None
                    ac = (after_item.get("confidence") or {}).get("level") if isinstance(after_item.get("confidence"), dict) else None
                    highlights.append(f"confidence.level: {_fmt_val(bc)} -> {_fmt_val(ac)}")

    elif layer == "product_keywords":
        for fk in PK_TRACK_FIELDS:
            if before_item.get(fk) != after_item.get(fk):
                changed_fields.append(fk)
                if fk == "keywords":
                    b_kws = set(before_item.get("keywords") or [])
                    a_kws = set(after_item.get("keywords") or [])
                    kw_add = sorted(a_kws - b_kws)
                    kw_rem = sorted(b_kws - a_kws)
                    parts = []
                    if kw_add:
                        parts.append("+" + ",".join(kw_add))
                    if kw_rem:
                        parts.append("-" + ",".join(kw_rem))
                    highlights.append("keywords: " + (" / ".join(parts) if parts else "変更"))
                else:
                    highlights.append(f"{fk}: {_fmt_val(before_item.get(fk))} -> {_fmt_val(after_item.get(fk))}")

    elif layer == "review_queue":
        for fk in RQ_TRACK_FIELDS:
            if before_item.get(fk) != after_item.get(fk):
                changed_fields.append(fk)
                highlights.append(f"{fk}: {_fmt_val(before_item.get(fk))} -> {_fmt_val(after_item.get(fk))}")

    # Fallback: capture any other changed top-level keys
    if not changed_fields:
        all_keys = sorted(set(before_item) | set(after_item))
        for k in all_keys:
            if k == "_detailOverrides":
                continue
            if before_item.get(k) != after_item.get(k):
                changed_fields.append(k)
        highlights.append("fields: " + ", ".join(changed_fields[:8]))

    return changed_fields, highlights[:8]


def _build_item_map(layer, items):
    out = {}
    dups = []
    for it in items:
        if not isinstance(it, dict):
            continue
        k = _item_key(layer, it)
        if not k:
            continue
        if k in out:
            dups.append(k)
        out[k] = it
    return out, sorted(set(dups))


def compute_diff(before, after):
    layer_summaries = {}
    added = {}
    removed = {}
    modified = {}
    transitions = {}
    transition_counts = {}
    duplicate_keys = {}
    alerts = []

    for layer in DIFF_LAYERS:
        b_items = _extract_entries(layer, before)
        a_items = _extract_entries(layer, after)
        b_map, b_dups = _build_item_map(layer, b_items)
        a_map, a_dups = _build_item_map(layer, a_items)

        if b_dups or a_dups:
            duplicate_keys[layer] = {"before": b_dups, "after": a_dups}
            if b_dups:
                alerts.append(f"`{layer}` (更新前) に重複キーがあります: {', '.join(b_dups[:5])}")
            if a_dups:
                alerts.append(f"`{layer}` (更新後) に重複キーがあります: {', '.join(a_dups[:5])}")

        add_keys = sorted(set(a_map) - set(b_map))
        rem_keys = sorted(set(b_map) - set(a_map))
        common_keys = sorted(set(b_map) & set(a_map))

        added[layer] = [{"key": k, "label": _item_label(layer, a_map[k])} for k in add_keys]
        removed[layer] = [{"key": k, "label": _item_label(layer, b_map[k])} for k in rem_keys]

        layer_trans = []
        layer_mods = []
        field_counter = collections.defaultdict(collections.Counter)
        for k in common_keys:
            b_states = _extract_states(layer, b_map[k])
            a_states = _extract_states(layer, a_map[k])
            for field in sorted(set(b_states) | set(a_states)):
                bv = b_states.get(field)
                av = a_states.get(field)
                if bv != av:
                    pair = f"{bv if bv is not None else '(未設定)'} -> {av if av is not None else '(未設定)'}"
                    field_counter[field][pair] += 1
                    layer_trans.append({
                        "key": k,
                        "field": field,
                        "before": bv,
                        "after": av,
                        "label": _item_label(layer, a_map[k]),
                    })

            changed_fields, highlights = _detect_content_changes(layer, b_map[k], a_map[k])
            if changed_fields:
                layer_mods.append({
                    "key": k,
                    "label": _item_label(layer, a_map[k]),
                    "changedFields": changed_fields,
                    "highlights": highlights,
                })

        transitions[layer] = layer_trans
        modified[layer] = layer_mods
        transition_counts[layer] = {f: dict(sorted(c.items())) for f, c in sorted(field_counter.items())}

        b_count = len(b_items)
        a_count = len(a_items)
        delta = a_count - b_count
        layer_summaries[layer] = {
            "before": b_count,
            "after": a_count,
            "delta": delta,
            "added": len(add_keys),
            "removed": len(rem_keys),
            "modified": len(layer_mods),
            "transitions": len(layer_trans),
        }

        non_regressing_skip = layer in ("ledger", "review_queue")
        if not non_regressing_skip and delta < 0:
            alerts.append(f"`{layer}` の件数が減少しています（{b_count} → {a_count}, 差分 {delta}）")
        if not non_regressing_skip and rem_keys:
            alerts.append(f"`{layer}` に削除項目があります（{len(rem_keys)}件）")

    # Council confirmed metric
    b_conf = sum(1 for it in _extract_entries("council", before) if it.get("status") == "confirmed")
    a_conf = sum(1 for it in _extract_entries("council", after) if it.get("status") == "confirmed")
    conf_delta = a_conf - b_conf
    if conf_delta < 0:
        alerts.append(f"`council.confirmed` 件数が減少しています（{b_conf} → {a_conf}, 差分 {conf_delta}）")

    return {
        "layers": layer_summaries,
        "councilConfirmed": {"before": b_conf, "after": a_conf, "delta": conf_delta},
        "added": added,
        "removed": removed,
        "modified": modified,
        "transitions": transitions,
        "transitionCounts": transition_counts,
        "duplicateKeys": duplicate_keys,
        "alerts": alerts,
    }


def _fmt_delta(delta):
    if delta > 0:
        return f"+{delta}"
    return str(delta)


def render_markdown(diff, base_label, target_label, max_items=50, generated_at=None):
    ts = generated_at or datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    lines = [
        "# データ差分レポート",
        "",
        f"- 比較元: `{base_label}`",
        f"- 比較先: `{target_label}`",
        f"- 生成日時: {ts}",
        "",
    ]

    if diff["alerts"]:
        has_dup = bool(diff.get("duplicateKeys"))
        header = "**減少・削除・重複アラート**" if has_dup else "**減少・削除アラート**"
        lines.extend([
            "> [!WARNING]",
            f"> {header}",
        ])
        for alert in diff["alerts"]:
            lines.append(f"> - {alert}")
        lines.append("")

    lines.extend([
        "## レイヤー別件数・差分サマリー",
        "",
        "| レイヤー | 更新前 | 更新後 | 差分 | 新規 | 削除 | 内容変更 | 状態遷移 |",
        "|---|---:|---:|---:|---:|---:|---:|---:|",
    ])
    for layer in ("plans", "budgets", "bids", "proposals", "council"):
        s = diff["layers"][layer]
        lines.append(
            f"| `{layer}` | {s['before']} | {s['after']} | {_fmt_delta(s['delta'])} "
            f"| {s['added']} | {s['removed']} | {s.get('modified', 0)} | {s['transitions']} |"
        )
    cc = diff["councilConfirmed"]
    lines.append(
        f"| `council (confirmed)` | {cc['before']} | {cc['after']} | {_fmt_delta(cc['delta'])} | - | - | - | - |"
    )
    for layer, label in (
        ("ledger", "ledger (cells)"),
        ("product_keywords", "product_keywords"),
        ("review_queue", "review_queue"),
    ):
        s = diff["layers"].get(layer)
        if not s:
            continue
        lines.append(
            f"| `{label}` | {s['before']} | {s['after']} | {_fmt_delta(s['delta'])} "
            f"| {s['added']} | {s['removed']} | {s.get('modified', 0)} | {s['transitions']} |"
        )
    lines.append("")

    lines.append("## 状態遷移サマリー")
    lines.append("")
    has_trans_summary = False
    for layer in DIFF_LAYERS:
        tc = diff["transitionCounts"].get(layer) or {}
        if not tc:
            continue
        has_trans_summary = True
        lines.append(f"### `{layer}`")
        for field, pairs in tc.items():
            for pair, cnt in pairs.items():
                lines.append(f"- `{field}`: {pair} ({cnt}件)")
        lines.append("")
    if not has_trans_summary:
        lines.append("- 状態遷移はありません。")
        lines.append("")

    lines.append("## 新規・削除・状態遷移・内容変更の詳細")
    lines.append("")
    has_detail = False
    for layer in DIFF_LAYERS:
        adds = diff["added"][layer]
        rems = diff["removed"][layer]
        trans = diff["transitions"][layer]
        mods = (diff.get("modified") or {}).get(layer) or []
        if not adds and not rems and not trans and not mods:
            continue
        has_detail = True
        lines.append(f"### `{layer}`")
        if adds:
            lines.append(f"**新規追加 ({len(adds)}件)**")
            for entry in adds[:max_items]:
                lines.append(f"- `+` `{entry['key']}` — {entry['label']}")
            if len(adds) > max_items:
                lines.append(f"- ...（他 {len(adds) - max_items}件省略）")
        if rems:
            lines.append(f"**削除候補 ({len(rems)}件)**")
            for entry in rems[:max_items]:
                lines.append(f"- `-` `{entry['key']}` — {entry['label']}")
            if len(rems) > max_items:
                lines.append(f"- ...（他 {len(rems) - max_items}件省略）")
        if trans:
            lines.append(f"**状態遷移 ({len(trans)}件)**")
            for entry in trans[:max_items]:
                bv = entry["before"] if entry["before"] is not None else "(未設定)"
                av = entry["after"] if entry["after"] is not None else "(未設定)"
                lines.append(f"- `~` `{entry['key']}` (`{entry['field']}`: {bv} -> {av}) — {entry['label']}")
            if len(trans) > max_items:
                lines.append(f"- ...（他 {len(trans) - max_items}件省略）")
        if mods:
            lines.append(f"**内容変更 ({len(mods)}件)**")
            for entry in mods[:max_items]:
                fields_txt = ", ".join(entry.get("changedFields") or [])
                hl_txt = " / ".join(entry.get("highlights") or [])
                detail = f" — {hl_txt}" if hl_txt else ""
                lines.append(f"- `*` `{entry['key']}` [{fields_txt}]{detail}")
            if len(mods) > max_items:
                lines.append(f"- ...（他 {len(mods) - max_items}件省略）")
        lines.append("")
    if not has_detail:
        lines.append("- 差分なし。")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Generate Markdown/JSON diff report for data layers.")
    parser.add_argument("--base", default="HEAD", help="Base git ref (default: HEAD)")
    parser.add_argument("--target", default="WORKTREE", help="Target git ref or WORKTREE (default: WORKTREE)")
    parser.add_argument("--before-dir", help="Before snapshot directory (overrides --base)")
    parser.add_argument("--after-dir", help="After snapshot directory (overrides --target)")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    parser.add_argument("--output", help="Write report to file path instead of stdout")
    parser.add_argument("--max-items", type=int, default=50, help="Max detail items per section (default: 50)")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if bool(args.before_dir) != bool(args.after_dir):
        print("--before-dir and --after-dir must be specified together", file=sys.stderr)
        return 2

    if args.before_dir:
        before = load_snapshot_from_dir(args.before_dir)
        after = load_snapshot_from_dir(args.after_dir)
        base_label = args.before_dir
        target_label = args.after_dir
    else:
        before = load_snapshot_from_git(args.base, ROOT)
        if args.target.upper() == "WORKTREE":
            after = load_snapshot_from_dir(ROOT)
            target_label = "WORKTREE"
        else:
            after = load_snapshot_from_git(args.target, ROOT)
            target_label = args.target
        base_label = args.base

    diff = compute_diff(before, after)
    if args.format == "json":
        out_text = json.dumps(diff, ensure_ascii=False, indent=2) + "\n"
    else:
        out_text = render_markdown(diff, base_label, target_label, max_items=max(1, args.max_items))

    if args.output:
        out_path = pathlib.Path(args.output)
        atomic_write_text(out_path, out_text, encoding="utf-8")
        print(f"Wrote diff report to {out_path}")
    else:
        sys.stdout.write(out_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
