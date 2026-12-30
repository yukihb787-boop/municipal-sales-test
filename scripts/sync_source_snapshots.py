#!/usr/bin/env python3
"""Compute, check, and synchronize proposal sourceSnapshot metadata.

Each proposal in data/proposals.json records the canonical hashes and key
metadata of every source referenced in evidenceRefs so that silent upstream
edits can be detected even outside git diffs.

Usage:
    python3 scripts/sync_source_snapshots.py [--root <repo>] [--check] [--write] [--format text|json]
"""
import argparse
import hashlib
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from atomic_io import atomic_write_json  # noqa: E402
from bids_loader import build_bid_lookup, load_bids_merged, resolve_bid_ref  # noqa: E402
from council_loader import merge_council_maps  # noqa: E402

SNAPSHOT_LAYERS = ("plans", "budgets", "bids", "councils")
DEFAULT_SNAPSHOTS_REL = pathlib.Path("state") / "proposal-source-snapshots.json"


def canon_hash_8(obj):
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]


def _read_json_if_exists(path):
    p = pathlib.Path(path)
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def load_snapshot_for_root(root_dir):
    root = pathlib.Path(root_dir)
    snap = {
        "plans": _read_json_if_exists(root / "data" / "plans.json"),
        "budgets": _read_json_if_exists(root / "data" / "budgets.json"),
        "bids": load_bids_merged(root),
        "proposals": _read_json_if_exists(root / "data" / "proposals.json"),
        "council_index": _read_json_if_exists(root / "data" / "council" / "index.json"),
        "council_details": {},
        "proposal_source_snapshots": _read_json_if_exists(root / DEFAULT_SNAPSHOTS_REL),
    }
    ci = snap.get("council_index") or {}
    for city in ci.get("cities") or []:
        cid = city.get("cityId")
        if cid:
            det = _read_json_if_exists(root / "data" / "council" / f"{cid}.json")
            if det:
                snap["council_details"][cid] = det
    return snap


def build_source_lookups(snap):
    """Build fast lookup maps for plans, budgets, bids, and councils."""
    plans_by_city = {
        p.get("cityId"): p
        for p in ((snap.get("plans") or {}).get("items") or [])
        if isinstance(p, dict) and p.get("cityId")
    }
    budgets_by_city = {}
    budget_items_by_id = {}
    for b in ((snap.get("budgets") or {}).get("items") or []):
        if not isinstance(b, dict) or not b.get("cityId"):
            continue
        cid = b["cityId"]
        budgets_by_city[cid] = b
        for it in (b.get("items") or []):
            if isinstance(it, dict) and it.get("id"):
                budget_items_by_id[it["id"]] = (cid, b.get("fiscalYear"), it, b)
        for arch in (b.get("archives") or []):
            if not isinstance(arch, dict):
                continue
            for it in (arch.get("items") or []):
                if isinstance(it, dict) and it.get("id"):
                    budget_items_by_id[it["id"]] = (cid, arch.get("fiscalYear"), it, arch)
    bids_by_rkey, bids_by_cno_list = build_bid_lookup((snap.get("bids") or {}).get("items") or [])
    bids_by_cno = {
        b.get("controlNo"): b
        for b in ((snap.get("bids") or {}).get("items") or [])
        if isinstance(b, dict) and b.get("controlNo")
    }
    council_by_id = merge_council_maps(
        snap.get("council_index"),
        snap.get("council_details"),
    )
    return {
        "plans_by_city": plans_by_city,
        "budgets_by_city": budgets_by_city,
        "budget_items_by_id": budget_items_by_id,
        "bids_by_rkey": bids_by_rkey,
        "bids_by_cno_list": bids_by_cno_list,
        "bids_by_cno": bids_by_cno,
        "council_by_id": council_by_id,
    }


def compute_proposal_source_snapshot(prop, snap, lookups=None):
    """Return canonical sourceSnapshot dict for one proposal."""
    if lookups is None:
        lookups = build_source_lookups(snap)
    pid = prop.get("id")
    refs = prop.get("evidenceRefs") if isinstance(prop.get("evidenceRefs"), dict) else {}

    plans_out = {}
    for pref in sorted(set(x for x in (refs.get("plans") or []) if isinstance(x, str) and ":" in x)):
        rcity, rkey = pref.split(":", 1)
        sec = (lookups["plans_by_city"].get(rcity) or {}).get(rkey)
        if not isinstance(sec, dict):
            continue
        entry = {
            "hash": canon_hash_8(sec),
            "url": sec.get("url"),
            "pdfUrl": sec.get("pdfUrl"),
            "retrievedAt": sec.get("retrievedAt"),
        }
        if rkey == "mayorPolicy":
            entry["status"] = sec.get("status")
        plans_out[pref] = entry

    budgets_out = {}
    budget_items_by_id = lookups.get("budget_items_by_id") or {}
    for bref in sorted(set(x for x in (refs.get("budgets") or []) if isinstance(x, str) and x)):
        bud = lookups["budgets_by_city"].get(bref)
        if isinstance(bud, dict):
            all_items = list(bud.get("items") or [])
            archive_fys = []
            for arch in (bud.get("archives") or []):
                if isinstance(arch, dict):
                    if arch.get("fiscalYear"):
                        archive_fys.append(arch["fiscalYear"])
                    all_items.extend(arch.get("items") or [])
            item_ids = sorted(
                it["id"]
                for it in all_items
                if isinstance(it, dict) and it.get("id") and pid in (it.get("proposalIds") or [])
            )
            entry = {
                "hash": canon_hash_8(bud),
                "fiscalYear": bud.get("fiscalYear"),
                "status": bud.get("status"),
                "itemIds": item_ids,
            }
            if archive_fys:
                entry["archiveFiscalYears"] = sorted(set(archive_fys))
            budgets_out[bref] = entry
        elif bref in budget_items_by_id:
            _, fy, bit, container = budget_items_by_id[bref]
            budgets_out[bref] = {
                "hash": canon_hash_8(bit),
                "fiscalYear": fy,
                "status": container.get("status"),
                "itemIds": [bref],
            }

    bids_out = {}
    bids_by_rkey = lookups.get("bids_by_rkey") or {}
    bids_by_cno_list = lookups.get("bids_by_cno_list") or {}
    pcity = prop.get("cityId")
    for bref in sorted(set(x for x in (refs.get("bids") or []) if isinstance(x, str) and x)):
        bid = resolve_bid_ref(bref, bids_by_rkey, bids_by_cno_list, city_id=pcity)
        if not isinstance(bid, dict):
            continue
        bids_out[bref] = {
            "hash": canon_hash_8(bid),
            "openDate": bid.get("openDate"),
            "amount": bid.get("amount"),
            "verificationStatus": bid.get("verificationStatus"),
        }

    councils_out = {}
    for cid in sorted(set(x for x in (refs.get("councils") or []) if isinstance(x, str) and x)):
        c_obj = lookups["council_by_id"].get(cid)
        if not isinstance(c_obj, dict):
            continue
        councils_out[cid] = {
            "hash": canon_hash_8(c_obj),
            "status": c_obj.get("status"),
        }

    return {
        "capturedAt": prop.get("lastVerifiedAt"),
        "plans": plans_out,
        "budgets": budgets_out,
        "bids": bids_out,
        "councils": councils_out,
    }


def get_stored_source_snapshot(prop, snap=None):
    """Return stored sourceSnapshot dict for one proposal.

    Reads from ``snap["proposal_source_snapshots"]["snapshots"][pid]`` when
    separated snapshots are loaded, falling back to legacy inline
    ``prop["sourceSnapshot"]`` when comparing against pre-migration commits.
    """
    pid = prop.get("id")
    if isinstance(snap, dict):
        ext = snap.get("proposal_source_snapshots")
        if isinstance(ext, dict) and isinstance(ext.get("snapshots"), dict):
            return ext["snapshots"].get(pid)
    return prop.get("sourceSnapshot")


def diff_proposal_source_snapshot(prop, snap, lookups=None, include_captured_at=False, stored_override=None):
    """Compare stored sourceSnapshot against live source snapshot.

    Returns a list of drift dicts for this proposal (empty if synchronized).
    """
    pid = prop.get("id")
    stored = stored_override if stored_override is not None else get_stored_source_snapshot(prop, snap)
    expected = compute_proposal_source_snapshot(prop, snap, lookups=lookups)
    if not isinstance(stored, dict):
        return [{
            "proposalId": pid,
            "layer": "meta",
            "sourceId": "sourceSnapshot",
            "issue": "missing_snapshot",
            "storedHash": None,
            "currentHash": None,
        }]

    drifts = []
    if include_captured_at and stored.get("capturedAt") != expected.get("capturedAt"):
        drifts.append({
            "proposalId": pid,
            "layer": "meta",
            "sourceId": "capturedAt",
            "issue": "captured_at_mismatch",
            "storedHash": stored.get("capturedAt"),
            "currentHash": expected.get("capturedAt"),
        })

    for layer in SNAPSHOT_LAYERS:
        s_map = stored.get(layer) if isinstance(stored.get(layer), dict) else {}
        e_map = expected.get(layer) or {}
        for ref_id in sorted(set(s_map) | set(e_map)):
            if ref_id not in s_map:
                drifts.append({
                    "proposalId": pid,
                    "layer": layer,
                    "sourceId": ref_id,
                    "issue": "missing_in_snapshot",
                    "storedHash": None,
                    "currentHash": e_map[ref_id].get("hash"),
                })
            elif ref_id not in e_map:
                drifts.append({
                    "proposalId": pid,
                    "layer": layer,
                    "sourceId": ref_id,
                    "issue": "stale_snapshot_key",
                    "storedHash": s_map[ref_id].get("hash") if isinstance(s_map[ref_id], dict) else None,
                    "currentHash": None,
                })
            else:
                sh = s_map[ref_id].get("hash") if isinstance(s_map[ref_id], dict) else None
                eh = e_map[ref_id].get("hash")
                if sh != eh:
                    drifts.append({
                        "proposalId": pid,
                        "layer": layer,
                        "sourceId": ref_id,
                        "issue": "hash_mismatch",
                        "storedHash": sh,
                        "currentHash": eh,
                    })
                elif s_map[ref_id] != e_map[ref_id]:
                    drifts.append({
                        "proposalId": pid,
                        "layer": layer,
                        "sourceId": ref_id,
                        "issue": "metadata_mismatch",
                        "storedHash": sh,
                        "currentHash": eh,
                    })
    return drifts


def sync_source_snapshots(root=ROOT, write=False, check=False):
    root = pathlib.Path(root)
    snap = load_snapshot_for_root(root)
    proposals_payload = snap.get("proposals")
    if not isinstance(proposals_payload, dict) or not isinstance(proposals_payload.get("items"), list):
        raise ValueError("data/proposals.json missing or invalid")
    lookups = build_source_lookups(snap)

    snap_path = root / DEFAULT_SNAPSHOTS_REL
    existing_ext = snap.get("proposal_source_snapshots")
    existing_map = (
        existing_ext.get("snapshots")
        if isinstance(existing_ext, dict) and isinstance(existing_ext.get("snapshots"), dict)
        else {}
    )

    drifts = []
    updated_proposals = 0
    inline_stripped = 0
    new_snapshots = {}
    valid_pids = set()

    for prop in proposals_payload["items"]:
        if not isinstance(prop, dict):
            continue
        pid = prop.get("id")
        if pid:
            valid_pids.add(pid)
        p_drifts = diff_proposal_source_snapshot(prop, snap, lookups=lookups, include_captured_at=True)
        if p_drifts:
            drifts.extend(p_drifts)
        expected = compute_proposal_source_snapshot(prop, snap, lookups=lookups)
        if pid:
            new_snapshots[pid] = expected
        has_inline = "sourceSnapshot" in prop
        ext_diff = (existing_map.get(pid) != expected) if pid else False
        if has_inline or ext_diff:
            updated_proposals += 1
            if write and has_inline:
                del prop["sourceSnapshot"]
                inline_stripped += 1

    stale_ext_keys = sorted(set(existing_map) - valid_pids)
    for sk in stale_ext_keys:
        drifts.append({
            "proposalId": sk,
            "layer": "meta",
            "sourceId": "sourceSnapshot",
            "issue": "stale_proposal_snapshot",
            "storedHash": None,
            "currentHash": None,
        })

    new_ext_payload = {
        "schemaVersion": 1,
        "updatedAt": proposals_payload.get("updatedAt"),
        "snapshots": new_snapshots,
    }
    ext_changed = existing_ext != new_ext_payload

    written = False
    if write:
        if inline_stripped > 0:
            prop_path = root / "data" / "proposals.json"
            atomic_write_json(prop_path, proposals_payload, indent=1)
            written = True
        if ext_changed or not snap_path.exists():
            atomic_write_json(snap_path, new_ext_payload, indent=1)
            written = True

    return {
        "totalProposals": len(proposals_payload["items"]),
        "driftedProposals": len({d["proposalId"] for d in drifts}),
        "driftCount": len(drifts),
        "updatedProposals": updated_proposals,
        "inlineStripped": inline_stripped,
        "staleExternalKeys": len(stale_ext_keys),
        "written": written,
        "drifts": drifts,
    }


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Synchronize or check proposal sourceSnapshot metadata.")
    parser.add_argument("--root", default=str(ROOT), help="Repository root path")
    parser.add_argument("--check", action="store_true", help="Exit 1 if any sourceSnapshot is out of sync")
    parser.add_argument("--write", action="store_true", help="Write state/proposal-source-snapshots.json atomically and strip inline copies")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        res = sync_source_snapshots(root=pathlib.Path(args.root), write=args.write, check=args.check)
    except (ValueError, json.JSONDecodeError, FileNotFoundError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.format == "json":
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        if args.write:
            print(
                f"OK sync_source_snapshots total={res['totalProposals']} "
                f"updated={res['updatedProposals']} written={res['written']}"
            )
        elif res["driftCount"] == 0:
            print(f"OK sourceSnapshot total={res['totalProposals']} drifts=0")
        else:
            print(
                f"DRIFT sourceSnapshot proposals={res['driftedProposals']}/{res['totalProposals']} "
                f"drifts={res['driftCount']}"
            )
            for d in res["drifts"][:50]:
                print(
                    f"- {d['proposalId']} {d['layer']}:{d['sourceId']} "
                    f"{d['issue']} stored={d['storedHash']} current={d['currentHash']}"
                )
    if args.check and res["driftCount"] > 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
