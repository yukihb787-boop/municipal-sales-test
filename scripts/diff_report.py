#!/usr/bin/env python3
"""Generate a Markdown diff report comparing two snapshots of repository data.

Supports comparing:
  - Git ref vs worktree (default: --base HEAD --target WORKTREE)
  - Git ref vs Git ref (e.g. --base main --target HEAD)
  - Directory vs directory (--before-dir <dir> --after-dir <dir>)

Usage:
    python3 scripts/diff_report.py [--base HEAD] [--target WORKTREE] [--output path] [--max-items 50]
    python3 scripts/diff_report.py --before-dir dirA --after-dir dirB [--output path] [--max-items 50]
"""
import argparse
import collections
import datetime
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from atomic_io import atomic_write_text  # noqa: E402

TARGET_FILES = {
    "plans": "data/plans.json",
    "budgets": "data/budgets.json",
    "bids": "data/bids.json",
    "proposals": "data/proposals.json",
    "council": "data/council/index.json",
    "ledger": "state/collection-ledger.json",
}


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
    return {key: _read_json_if_exists(root / rel) for key, rel in TARGET_FILES.items()}


def load_snapshot_from_git(ref, repo_root=ROOT):
    return {key: _read_json_from_git(ref, rel, repo_root) for key, rel in TARGET_FILES.items()}


def _item_key(layer, item):
    if layer in ("plans", "budgets"):
        return str(item.get("cityId") or "")
    if layer == "bids":
        return str(item.get("recordKey") or item.get("controlNo") or item.get("title") or "")
    if layer == "proposals":
        return str(item.get("id") or "")
    if layer == "council":
        return str(item.get("id") or "")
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
    return _item_key(layer, item)


def _extract_entries(layer, payload):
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
        return {"status": item.get("status")}
    if layer == "ledger":
        return {"state": item.get("state")}
    return {}


def compute_diff(before, after):
    layer_summaries = {}
    added = {}
    removed = {}
    transitions = {}
    transition_counts = {}
    alerts = []

    for layer in ("plans", "budgets", "bids", "proposals", "council", "ledger"):
        b_items = _extract_entries(layer, before.get(layer))
        a_items = _extract_entries(layer, after.get(layer))
        b_map = {_item_key(layer, it): it for it in b_items if _item_key(layer, it)}
        a_map = {_item_key(layer, it): it for it in a_items if _item_key(layer, it)}

        add_keys = sorted(set(a_map) - set(b_map))
        rem_keys = sorted(set(b_map) - set(a_map))
        common_keys = sorted(set(b_map) & set(a_map))

        added[layer] = [{"key": k, "label": _item_label(layer, a_map[k])} for k in add_keys]
        removed[layer] = [{"key": k, "label": _item_label(layer, b_map[k])} for k in rem_keys]

        layer_trans = []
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

        transitions[layer] = layer_trans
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
            "transitions": len(layer_trans),
        }

        if layer != "ledger" and delta < 0:
            alerts.append(f"`{layer}` の件数が減少しています（{b_count} → {a_count}, 差分 {delta}）")
        if layer != "ledger" and rem_keys:
            alerts.append(f"`{layer}` に削除項目があります（{len(rem_keys)}件）")

    # Council confirmed metric
    b_conf = sum(1 for it in _extract_entries("council", before.get("council")) if it.get("status") == "confirmed")
    a_conf = sum(1 for it in _extract_entries("council", after.get("council")) if it.get("status") == "confirmed")
    conf_delta = a_conf - b_conf
    if conf_delta < 0:
        alerts.append(f"`council.confirmed` 件数が減少しています（{b_conf} → {a_conf}, 差分 {conf_delta}）")

    return {
        "layers": layer_summaries,
        "councilConfirmed": {"before": b_conf, "after": a_conf, "delta": conf_delta},
        "added": added,
        "removed": removed,
        "transitions": transitions,
        "transitionCounts": transition_counts,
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
        lines.extend([
            "> [!WARNING]",
            "> **減少・削除アラート**",
        ])
        for alert in diff["alerts"]:
            lines.append(f"> - {alert}")
        lines.append("")

    lines.extend([
        "## レイヤー別件数・差分サマリー",
        "",
        "| レイヤー | 更新前 | 更新後 | 差分 | 新規 | 削除 | 状態遷移 |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ])
    for layer in ("plans", "budgets", "bids", "proposals", "council"):
        s = diff["layers"][layer]
        lines.append(
            f"| `{layer}` | {s['before']} | {s['after']} | {_fmt_delta(s['delta'])} "
            f"| {s['added']} | {s['removed']} | {s['transitions']} |"
        )
    cc = diff["councilConfirmed"]
    lines.append(
        f"| `council (confirmed)` | {cc['before']} | {cc['after']} | {_fmt_delta(cc['delta'])} | - | - | - |"
    )
    ls = diff["layers"]["ledger"]
    lines.append(
        f"| `ledger (cells)` | {ls['before']} | {ls['after']} | {_fmt_delta(ls['delta'])} "
        f"| {ls['added']} | {ls['removed']} | {ls['transitions']} |"
    )
    lines.append("")

    lines.append("## 状態遷移サマリー")
    lines.append("")
    has_trans_summary = False
    for layer in ("council", "proposals", "budgets", "ledger"):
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

    lines.append("## 新規・削除・状態遷移の詳細")
    lines.append("")
    has_detail = False
    for layer in ("plans", "budgets", "bids", "proposals", "council", "ledger"):
        adds = diff["added"][layer]
        rems = diff["removed"][layer]
        trans = diff["transitions"][layer]
        if not adds and not rems and not trans:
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
        lines.append("")
    if not has_detail:
        lines.append("- 差分なし。")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Generate Markdown diff report for data layers.")
    parser.add_argument("--base", default="HEAD", help="Base git ref (default: HEAD)")
    parser.add_argument("--target", default="WORKTREE", help="Target git ref or WORKTREE (default: WORKTREE)")
    parser.add_argument("--before-dir", help="Before snapshot directory (overrides --base)")
    parser.add_argument("--after-dir", help="After snapshot directory (overrides --target)")
    parser.add_argument("--output", help="Write Markdown report to file path instead of stdout")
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
    md = render_markdown(diff, base_label, target_label, max_items=max(1, args.max_items))
    if args.output:
        out_path = pathlib.Path(args.output)
        atomic_write_text(out_path, md, encoding="utf-8")
        print(f"Wrote diff report to {out_path}")
    else:
        sys.stdout.write(md)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
