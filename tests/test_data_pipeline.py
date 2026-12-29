import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from analyze_impact import (  # noqa: E402
    analyze_impact,
    load_snapshot_from_dir as load_impact_snapshot,
    merge_review_queue,
)
from build_council_data import INDEX_FIELDS, PUBLIC_FIELDS, convert  # noqa: E402
from build_ledger import build_ledger  # noqa: E402
from diff_report import compute_diff, load_snapshot_from_dir, render_markdown  # noqa: E402
from export_brief_md import (  # noqa: E402
    CITY_IDS,
    CITY_NAME_MAP,
    MD_LINK_RE,
    check_brief_markdown,
    load_repo_data,
    render_brief_markdown,
)
from validate_data import match_product_keywords, validate  # noqa: E402


def sample(**overrides):
    item = {
        "id": "ageo_test_1", "cityId": "ageo", "meetingDate": "2026-09-16",
        "session": "令和8年9月定例会", "category": "general-question",
        "theme": "樹木管理", "questionSummary": "質問", "answerSummary": "答弁",
        "answererRole": "部長", "stance": "推進", "progress": "検討中",
        "pascoFields": ["環境保全"], "facts": [], "unknowns": [],
        "officialUrl": "https://example.lg.jp/", "sourceTitle": "公式",
        "retrievedAt": "2026-12-27T00:00:00+09:00", "status": "confirmed",
        "inferences": ["内部メモ"], "contentHash": "sha256:x",
    }
    item.update(overrides)
    return item


class ConvertTest(unittest.TestCase):
    def test_allowlist_drops_internal_fields(self):
        [out] = convert([sample()])
        self.assertEqual(set(out), set(PUBLIC_FIELDS))
        self.assertNotIn("inferences", out)
        self.assertEqual(out["sessionKey"], "2026-09")
        self.assertEqual(out["progressBucket"], "検討")
        self.assertIsNone(out["closed"])

    def test_withdrawn_is_flagged_closed(self):
        [out] = convert([sample(
            status="provisional",
            answerSummary="質問取り下げのため答弁なし。")])
        self.assertEqual(out["closed"], "withdrawn")

    def test_missing_source_url_fails(self):
        with self.assertRaises(ValueError):
            convert([sample(officialUrl="")])

    def test_unmapped_progress_fails(self):
        with self.assertRaises(ValueError):
            convert([sample(progress="謎の進捗")])


class CommittedDataTest(unittest.TestCase):
    def test_validate_script_passes(self):
        result = subprocess.run(
            [sys.executable, "scripts/validate_data.py"],
            cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_index_fields_are_allowlisted(self):
        index = json.loads(
            (ROOT / "data/council/index.json").read_text(encoding="utf-8"))
        for item in index["items"]:
            self.assertLessEqual(set(item), set(INDEX_FIELDS))

    def test_ledger_covers_every_cell(self):
        ledger = json.loads(
            (ROOT / "state/collection-ledger.json").read_text(encoding="utf-8"))
        self.assertEqual(len(ledger["cells"]), 36)
        for cell in ledger["cells"]:
            self.assertIn(cell["state"], ledger["states"])

    def test_proposals_evidence_refs_exclude_flagged_bids(self):
        proposals = json.loads(
            (ROOT / "data/proposals.json").read_text(encoding="utf-8"))
        blocked = {"384210", "380112", "375201"}
        for prop in proposals["items"]:
            refs = prop["evidenceRefs"]
            self.assertEqual(set(refs.keys()), {"bids", "councils", "plans", "budgets"})
            for cno in refs["bids"]:
                self.assertNotIn(cno, blocked, f"{prop['id']} must not link flagged bid {cno}")
        sayama = next(p for p in proposals["items"] if p["id"] == "sayama_sewer_handover")
        self.assertEqual(sayama["aiState"], "ordered_follow")
        self.assertTrue(sayama["isAlreadyOrdered"])
        self.assertIn("388941", sayama["evidenceRefs"]["bids"])


class ValidateDataExtensionsTest(unittest.TestCase):
    def _copy_data_tree(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="validate_test_"))
        shutil.copytree(ROOT / "data", tmp / "data")
        self.addCleanup(shutil.rmtree, tmp, True)
        return tmp

    def test_missing_evidence_ref_targets_fail(self):
        tmp = self._copy_data_tree()
        prop_path = tmp / "data/proposals.json"
        data = json.loads(prop_path.read_text(encoding="utf-8"))
        data["items"][0]["evidenceRefs"]["bids"].append("999999")
        data["items"][0]["evidenceRefs"]["councils"].append("nonexistent_council_id")
        data["items"][0]["evidenceRefs"]["plans"].append("kasukabe:missingPlan")
        data["items"][0]["evidenceRefs"]["budgets"].append("unknown_city")
        prop_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("missing controlNo '999999'", joined)
        self.assertIn("missing id 'nonexistent_council_id'", joined)
        self.assertIn("missing plan key 'kasukabe:missingPlan'", joined)
        self.assertIn("missing city 'unknown_city'", joined)

    def test_flagged_bid_in_evidence_refs_fails(self):
        tmp = self._copy_data_tree()
        prop_path = tmp / "data/proposals.json"
        data = json.loads(prop_path.read_text(encoding="utf-8"))
        ageo_hazard = next(p for p in data["items"] if p["id"] == "ageo_hazard_ordered")
        ageo_hazard["evidenceRefs"]["bids"].append("384210")
        prop_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        bids_path = tmp / "data/bids.json"
        bids = json.loads(bids_path.read_text(encoding="utf-8"))
        bids["items"].append({"controlNo": "384210", "verificationStatus": "NOT_FOUND_DELETE_RECOMMENDED"})
        bids_path.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        self.assertTrue(
            any("flagged/unverified bid '384210'" in e for e in errors),
            errors,
        )

    def test_invalid_urls_across_layers_fail(self):
        tmp = self._copy_data_tree()
        # Corrupt one URL in bids, plans, budgets, proposals
        for rel, mutate in [
            ("data/bids.json", lambda d: d["items"][0].__setitem__("officialUrl", "javascript:alert(1)")),
            ("data/plans.json", lambda d: d["items"][0].__setitem__("officialUrl", "ftp://example.jp/")),
            ("data/budgets.json", lambda d: d["items"][0].__setitem__("officialUrl", "not-a-url")),
            ("data/proposals.json", lambda d: d["items"][0].__setitem__("officialUrl", "https://no-dot-host/path")),
        ]:
            p = tmp / rel
            d = json.loads(p.read_text(encoding="utf-8"))
            mutate(d)
            p.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("bids/", joined)
        self.assertIn("plans/", joined)
        self.assertIn("budgets/", joined)
        self.assertIn("proposals/", joined)

    def test_date_skew_emits_warning_without_failing(self):
        tmp = self._copy_data_tree()
        prop_path = tmp / "data/proposals.json"
        data = json.loads(prop_path.read_text(encoding="utf-8"))
        data["updatedAt"] = "2026-12-20"
        prop_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, warnings, _ = validate(tmp)
        self.assertEqual(errors, [])
        joined = "\n".join(warnings)
        self.assertIn("proposals.updatedAt (2026-12-20) < bids.updatedAt", joined)
        self.assertIn("388858", joined)

    def test_plan_url_format_and_top_page_substitution_fail(self):
        tmp = self._copy_data_tree()
        plans_path = tmp / "data/plans.json"
        data = json.loads(plans_path.read_text(encoding="utf-8"))
        # Substitute city top page for comprehensivePlan.url and corrupt dxPlan.pdfUrl
        data["items"][0]["comprehensivePlan"]["url"] = data["items"][0]["officialUrl"]
        data["items"][0]["dxPlan"]["pdfUrl"] = "javascript:void(0)"
        data["items"][0]["dxPlan"]["retrievedAt"] = "bad-date"
        plans_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("must not substitute city top page", joined)
        self.assertIn("dxPlan.pdfUrl: invalid http/https URL", joined)
        self.assertIn("dxPlan.retrievedAt: invalid or missing ISO date", joined)

    def test_plan_sources_integrity_and_schema_checks(self):
        tmp = self._copy_data_tree()
        prop_path = tmp / "data/proposals.json"
        data = json.loads(prop_path.read_text(encoding="utf-8"))
        p0 = data["items"][0]
        # Remove one ref, add a dangling ref, set invalid pdfPage and >40-char quote
        p0["planSources"] = [
            {
                "ref": p0["evidenceRefs"]["plans"][0],
                "pdfPage": 0,
                "printedPage": "",
                "quote": "あ" * 41,
                "note": "invalid page and quote",
            },
            {
                "ref": "kasukabe:nonexistentPlan",
                "pdfPage": None,
                "printedPage": None,
                "quote": None,
                "note": "",
            },
        ]
        prop_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("pdfPage must be null or positive integer", joined)
        self.assertIn("printedPage must be null or non-empty string", joined)
        self.assertIn("quote exceeds 40 chars", joined)
        self.assertIn("not in evidenceRefs.plans", joined)
        self.assertIn("note must be non-empty when pdfPage is null", joined)
        self.assertIn("missing from planSources", joined)

    def test_pinned_pdf_page_without_pdf_url_fails(self):
        tmp = self._copy_data_tree()
        prop_path = tmp / "data/proposals.json"
        data = json.loads(prop_path.read_text(encoding="utf-8"))
        # hanno:mayorPolicy has pdfUrl=null; pinning pdfPage must fail
        hanno = next(p for p in data["items"] if p["cityId"] == "hanno")
        mp_src = next(s for s in hanno["planSources"] if s["ref"] == "hanno:mayorPolicy")
        mp_src["pdfPage"] = 1
        prop_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("requires valid pdfUrl", joined)

    def test_mayor_policy_plan_sources_forbid_pages(self):
        tmp = self._copy_data_tree()
        prop_path = tmp / "data/proposals.json"
        data = json.loads(prop_path.read_text(encoding="utf-8"))
        kasukabe = next(p for p in data["items"] if p["id"] == "kasukabe_2027_infra")
        mp_src = next(s for s in kasukabe["planSources"] if s["ref"] == "kasukabe:mayorPolicy")
        mp_src["pdfPage"] = 11
        mp_src["printedPage"] = "11"
        prop_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("mayorPolicy must not specify pdfPage/printedPage", joined)


class NowRoadmapRegressionTest(unittest.TestCase):
    def test_council_json_files_are_formatted(self):
        council_files = sorted((ROOT / "data/council").glob("*.json"))
        self.assertEqual(len(council_files), 10)
        for path in council_files:
            text = path.read_text(encoding="utf-8")
            self.assertGreaterEqual(
                text.count("\n"),
                10,
                f"{path.name} must be pretty-printed across multiple lines",
            )

    def test_no_hidaka_404_url_and_no_http_urls_in_council(self):
        old_404 = "https://www.city.hidaka.lg.jp/material/files/group/30/R8-12ippansitumon.pdf"
        hidaka = json.loads(
            (ROOT / "data/council/hidaka.json").read_text(encoding="utf-8"))
        for item in hidaka["items"]:
            self.assertNotEqual(item.get("officialUrl"), old_404)
            for fact in item.get("facts") or []:
                self.assertNotIn(old_404, fact)

        for path in sorted((ROOT / "data/council").glob("*.json")):
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("http://", text, f"http:// link remains in {path.name}")

    def test_sayama_2026_09_ledger_matches_known_gaps(self):
        known_gaps = json.loads(
            (ROOT / "config/known-gaps.json").read_text(encoding="utf-8"))
        gap = next(
            g for g in known_gaps
            if g.get("cityId") == "sayama" and g.get("sessionKey") == "2026-09"
        )
        ledger = json.loads(
            (ROOT / "state/collection-ledger.json").read_text(encoding="utf-8"))
        cell = next(
            c for c in ledger["cells"]
            if c.get("cityId") == "sayama" and c.get("sessionKey") == "2026-09"
        )
        self.assertEqual(cell["state"], "pending_publication")
        self.assertEqual(cell["state"], gap["state"])

    def test_proposals_visible_text_excludes_internal_history(self):
        proposals = json.loads(
            (ROOT / "data/proposals.json").read_text(encoding="utf-8"))
        forbidden = ("旧記載", "削除推奨", "既発注除外", "【2026-12-28判断】", "12/20新規")
        for prop in proposals["items"]:
            visible_parts = [
                (prop.get("whyNow") or {}).get("budgetBid") or "",
                (prop.get("policyBasis") or {}).get("connectionNote") or "",
                " ".join(prop.get("keywords") or []),
            ]
            visible = "\n".join(visible_parts)
            for token in forbidden:
                self.assertNotIn(
                    token,
                    visible,
                    f"{prop['id']} visible text still contains internal note token {token!r}",
                )


class After2SchemaLedgerBaselineDiffTest(unittest.TestCase):
    def _copy_repo_data_and_state(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="after2_test_"))
        shutil.copytree(ROOT / "data", tmp / "data")
        shutil.copytree(ROOT / "state", tmp / "state")
        shutil.copytree(ROOT / "config", tmp / "config")
        self.addCleanup(shutil.rmtree, tmp, True)
        return tmp

    def test_proposals_have_valid_summary30_confidence_and_last_verified(self):
        proposals = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))
        forbidden = ("旧記載", "削除推奨", "既発注除外", "【2026-12-28判断】", "12/20新規")
        counts = {"高": 0, "中": 0, "低": 0}
        for prop in proposals["items"]:
            pid = prop["id"]
            self.assertIsInstance(prop.get("summary30"), str)
            self.assertGreaterEqual(len(prop["summary30"].strip()), 20, pid)
            conf = prop.get("confidence")
            self.assertIsInstance(conf, dict, pid)
            self.assertIn(conf.get("level"), ("高", "中", "低"), pid)
            self.assertIsInstance(conf.get("reason"), str, pid)
            self.assertTrue(conf["reason"].strip(), pid)
            counts[conf["level"]] += 1
            self.assertRegex(str(prop.get("lastVerifiedAt") or ""), r"^\d{4}-\d{2}-\d{2}$", pid)
            for tok in forbidden:
                self.assertNotIn(tok, prop["summary30"], pid)
                self.assertNotIn(tok, conf["reason"], pid)
        self.assertEqual(sum(counts.values()), 39)

    def test_validate_rejects_invalid_summary30_confidence_and_last_verified(self):
        tmp = self._copy_repo_data_and_state()
        prop_path = tmp / "data/proposals.json"
        data = json.loads(prop_path.read_text(encoding="utf-8"))
        data["items"][0]["summary30"] = "短すぎ"
        data["items"][0]["confidence"] = {"level": "最高", "reason": ""}
        data["items"][0]["lastVerifiedAt"] = "2026-13-40"
        prop_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("summary30 must be a string with at least 20 chars", joined)
        self.assertIn("confidence.level must be one of", joined)
        self.assertIn("confidence.reason must be a non-empty string", joined)
        self.assertIn("lastVerifiedAt must be a valid ISO date", joined)

    def test_ledger_attempt_tracking_and_idempotency(self):
        ledger = json.loads((ROOT / "state/collection-ledger.json").read_text(encoding="utf-8"))
        self.assertEqual(ledger.get("schemaVersion"), 2)
        self.assertEqual(len(ledger["cells"]), 36)
        required_keys = {"populationCount", "fetchedCount", "nextCheckAt", "attempts", "fetchError"}
        for cell in ledger["cells"]:
            self.assertTrue(required_keys.issubset(cell.keys()))
            if cell["state"] == "pending_publication":
                self.assertRegex(str(cell["nextCheckAt"] or ""), r"^\d{4}-\d{2}-\d{2}$")
        ageo12 = next(c for c in ledger["cells"] if c["cityId"] == "ageo" and c["sessionKey"] == "2026-12")
        self.assertEqual(ageo12["nextCheckAt"], "2027-01-05")

        # Verify --record-attempt sets fetch_error and --clear-error recovers
        tmp = self._copy_repo_data_and_state()
        r1 = subprocess.run(
            [
                sys.executable, str(ROOT / "scripts/build_ledger.py"),
                "--root", str(tmp),
                "--record-attempt",
                "--city", "sayama", "--session", "2026-09",
                "--population", "21", "--fetched", "19",
                "--checked-at", "2027-01-05",
                "--fetch-error", "503 temporary",
                "--error-code", "HTTP_503",
                "--error-url", "https://sayama.gijiroku.com/",
            ],
            capture_output=True, text=True,
        )
        self.assertEqual(r1.returncode, 0, r1.stderr)
        after_err = json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        cell = next(c for c in after_err["cells"] if c["cityId"] == "sayama" and c["sessionKey"] == "2026-09")
        self.assertEqual(cell["state"], "fetch_error")
        self.assertEqual(cell["populationCount"], 21)
        self.assertEqual(cell["fetchedCount"], 19)
        self.assertEqual(cell["attempts"], 2)
        self.assertEqual(cell["fetchError"]["code"], "HTTP_503")
        self.assertEqual(cell["nextCheckAt"], "2027-01-12")

        # Rebuild without flags keeps attempt fields and fetch_error intact
        rebuilt = build_ledger(root=tmp)
        cell_rebuilt = next(c for c in rebuilt["cells"] if c["cityId"] == "sayama" and c["sessionKey"] == "2026-09")
        self.assertEqual(cell_rebuilt["state"], "fetch_error")
        self.assertEqual(cell_rebuilt["attempts"], 2)

        # Clear error restores known-gap state (pending_publication)
        r2 = subprocess.run(
            [
                sys.executable, str(ROOT / "scripts/build_ledger.py"),
                "--root", str(tmp),
                "--record-attempt",
                "--city", "sayama", "--session", "2026-09",
                "--checked-at", "2027-01-12",
                "--clear-error",
            ],
            capture_output=True, text=True,
        )
        self.assertEqual(r2.returncode, 0, r2.stderr)
        after_clear = json.loads((tmp / "state/collection-ledger.json").read_text(encoding="utf-8"))
        cell_clear = next(c for c in after_clear["cells"] if c["cityId"] == "sayama" and c["sessionKey"] == "2026-09")
        self.assertEqual(cell_clear["state"], "pending_publication")
        self.assertIsNone(cell_clear["fetchError"])
        self.assertEqual(cell_clear["attempts"], 3)

    def test_validate_baseline_comparison_detects_regressions_and_accepts_manifest(self):
        tmp = self._copy_repo_data_and_state()
        # Same baseline passes
        errors, _, _ = validate(tmp)
        self.assertEqual(errors, [])

        # Manifest format baseline also passes
        errors_m, _, _ = validate(tmp, baseline_path=tmp / "data/manifest.json")
        self.assertEqual(errors_m, [])

        # Raise baseline above current to simulate regression on council, confirmed, city, bids
        bl_path = tmp / "state/validation-baseline.json"
        bl = json.loads(bl_path.read_text(encoding="utf-8"))
        bl["layers"]["bids"] += 1
        bl["layers"]["council"] += 2
        bl["council"]["confirmed"] += 3
        bl["council"]["byCity"]["ageo"] += 1
        bl_path.write_text(json.dumps(bl, ensure_ascii=False), encoding="utf-8")

        errors_reg, _, _ = validate(tmp)
        joined = "\n".join(errors_reg)
        self.assertIn("layers.bids decreased", joined)
        self.assertIn("layers.council decreased", joined)
        self.assertIn("council.confirmed decreased", joined)
        self.assertIn("council.byCity.ageo decreased", joined)

        # Lower baseline passes
        bl["layers"]["bids"] = 50
        bl["layers"]["council"] = 900
        bl["council"]["confirmed"] = 600
        bl["council"]["byCity"]["ageo"] = 100
        bl_path.write_text(json.dumps(bl, ensure_ascii=False), encoding="utf-8")
        errors_inc, _, _ = validate(tmp)
        self.assertEqual(errors_inc, [])

    def test_diff_report_markdown_counts_transitions_add_remove_and_alerts(self):
        before_dir = self._copy_repo_data_and_state()
        after_dir = self._copy_repo_data_and_state()

        # Mutate proposals: change confidence level & aiState, remove one item, add one item
        prop_path = after_dir / "data/proposals.json"
        props = json.loads(prop_path.read_text(encoding="utf-8"))
        props["items"][0]["confidence"]["level"] = "高"
        props["items"][0]["aiState"] = (
            "urgent" if props["items"][0]["aiState"] == "ordered_follow" else "ordered_follow"
        )
        removed_id = props["items"].pop()["id"]
        props["items"].append({
            "id": "kasukabe_new_test",
            "cityId": "kasukabe",
            "aiState": "nurture",
            "title": "テスト新規仮説",
            "confidence": {"level": "低", "reason": "テスト"},
        })
        prop_path.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

        # Mutate council index: downgrade 1 confirmed -> provisional (triggers confirmed decrease alert)
        idx_path = after_dir / "data/council/index.json"
        idx = json.loads(idx_path.read_text(encoding="utf-8"))
        conf_item = next(it for it in idx["items"] if it["status"] == "confirmed")
        conf_item["status"] = "provisional"
        idx_path.write_text(json.dumps(idx, ensure_ascii=False), encoding="utf-8")

        diff = compute_diff(load_snapshot_from_dir(before_dir), load_snapshot_from_dir(after_dir))
        md = render_markdown(diff, "before", "after", generated_at="2026-12-29 12:00:00")
        self.assertIn("減少・削除アラート", md)
        self.assertIn("`council.confirmed` 件数が減少しています", md)
        self.assertIn("`proposals` に削除項目があります", md)
        self.assertIn("kasukabe_new_test", md)
        self.assertIn(removed_id, md)
        self.assertIn("confidence.level", md)
        self.assertIn("aiState", md)
        self.assertIn("confirmed -> provisional", md)


class Fix5AndPropagationP0Test(unittest.TestCase):
    def _copy_repo_tree(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="fix5p0_test_"))
        shutil.copytree(ROOT / "data", tmp / "data")
        shutil.copytree(ROOT / "state", tmp / "state")
        shutil.copytree(ROOT / "config", tmp / "config")
        self.addCleanup(shutil.rmtree, tmp, True)
        return tmp

    def test_critical_5_fixes_regressions(self):
        # C-01: 4 previously ordered bids linked to ordered_follow proposals
        proposals = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))["items"]
        prop_map = {p["id"]: p for p in proposals}
        for cno, pid in [
            ("172335", "kasukabe_2027_infra"),
            ("172333", "kasukabe_sewer_water_gis"),
            ("371819", "hanno_gis_3d_forest"),
            ("346996", "hanno_gis_3d_forest"),
        ]:
            p = prop_map[pid]
            self.assertEqual(p["aiState"], "ordered_follow", pid)
            self.assertTrue(p["isAlreadyOrdered"], pid)
            self.assertIn(cno, p["evidenceRefs"]["bids"], f"{cno} missing from {pid}")

        # C-02: Hidaka amount unified to 22,000千円 (no stale 24,600千円)
        hidaka_p = prop_map["hidaka_komasho_gis"]
        hidaka_text = json.dumps(hidaka_p, ensure_ascii=False)
        self.assertIn("22,000千円", hidaka_text)
        self.assertNotIn("24,600千円", hidaka_text)

        # C-03: plans.json corrected across 4 cities
        plans = {p["cityId"]: p for p in json.loads((ROOT / "data/plans.json").read_text(encoding="utf-8"))["items"]}
        self.assertNotIn("統合型・公開型GIS更改", plans["ageo"]["dxPlan"]["summary"])
        self.assertNotIn("下水道台帳タブレット運用", plans["ageo"]["dxPlan"]["summary"])
        self.assertNotIn("道路維持管理支援システム", plans["ageo"]["dxPlan"]["summary"])
        self.assertNotIn("AI-OCR/RPA", "\n".join(plans["ageo"]["mayorPolicy"]["keyPillars"]))
        self.assertNotIn("指定道路台帳等電子化", plans["iruma"]["dxPlan"]["summary"])
        self.assertNotIn("道路・上下水道台帳の一体管理", plans["iruma"]["dxPlan"]["summary"])
        self.assertNotIn("庁内横断GIS整備", plans["tokorozawa"]["dxPlan"]["summary"])
        self.assertNotIn("インフラ点検DX", plans["tokorozawa"]["dxPlan"]["summary"])
        self.assertNotIn("公開型GIS活用", plans["hidaka"]["dxPlan"]["summary"])
        self.assertNotIn("地籍調査電算処理", plans["hidaka"]["dxPlan"]["summary"])

        # C-04: 4 tsurugashima + 5 ageo downgraded to provisional
        tsuru_ids = {
            "tsurugashima_20260615_2fc7146ea3", "tsurugashima_20260612_e1e3df48be",
            "tsurugashima_20260612_443218d302", "tsurugashima_20260612_be320bb58b",
        }
        ageo_ids = {
            "ageo_20260311_de840178fd", "ageo_20260311_6aa5563844",
            "ageo_20260310_e17de8a03c", "ageo_20260310_a2a3bcc198",
            "ageo_20260310_4a38981f0d",
        }
        tsuru = {it["id"]: it for it in json.loads((ROOT / "data/council/tsurugashima.json").read_text(encoding="utf-8"))["items"]}
        for cid in tsuru_ids:
            self.assertEqual(tsuru[cid]["status"], "provisional", cid)
        ageo = {it["id"]: it for it in json.loads((ROOT / "data/council/ageo.json").read_text(encoding="utf-8"))["items"]}
        for cid in ageo_ids:
            self.assertEqual(ageo[cid]["status"], "provisional", cid)
            self.assertNotIn("本項目の答弁ではない", ageo[cid]["stance"], cid)

        # C-05: Kawajima mayor unified to 藤間隆町長
        self.assertEqual(plans["kawajima"]["mayorPolicy"]["mayorName"], "藤間隆町長")
        kawa = json.loads((ROOT / "data/council/kawajima.json").read_text(encoding="utf-8"))["items"]
        kawa_rec = next(it for it in kawa if it["id"] == "kawajima_20260317_5bb1f87d6e")
        self.assertIn("藤間隆町長", kawa_rec["answererRole"])
        self.assertNotIn("飯島和夫", kawa_rec["answererRole"])

    def test_validate_bidirectional_budgets_policy_status_and_embedded_control_nos(self):
        tmp = self._copy_repo_tree()
        prop_path = tmp / "data/proposals.json"
        bud_path = tmp / "data/budgets.json"
        props = json.loads(prop_path.read_text(encoding="utf-8"))
        buds = json.loads(bud_path.read_text(encoding="utf-8"))

        # 1. Remove 'ageo' from ageo_gis_ordered.evidenceRefs.budgets (reverse mismatch)
        p_ageo = next(p for p in props["items"] if p["id"] == "ageo_gis_ordered")
        p_ageo["evidenceRefs"]["budgets"] = []
        # 2. Remove hidaka_komasho_gis from hidaka budget items proposalIds (forward mismatch)
        b_hidaka = next(b for b in buds["items"] if b["cityId"] == "hidaka")
        for bit in b_hidaka["items"]:
            bit["proposalIds"] = []
        # 3. Mismatch policyBasis.status
        p_kasu = next(p for p in props["items"] if p["id"] == "kasukabe_2027_infra")
        p_kasu["policyBasis"]["status"] = "UNACQUIRED"
        # 4. Embed nonexistent controlNo and unlinked existing controlNo in visible text
        p_toko = next(p for p in props["items"] if p["id"] == "tokorozawa_core_city_gis")
        p_toko["whyNow"]["budgetBid"] += " / 999999 / 172335"

        prop_path.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")
        bud_path.write_text(json.dumps(buds, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("evidenceRefs.budgets does not include 'ageo'", joined)
        self.assertIn("no budgets/hidaka.items[].proposalIds references 'hidaka_komasho_gis'", joined)
        self.assertIn("policyBasis.status ('UNACQUIRED') != plans/kasukabe.mayorPolicy.status ('CONFIRMED')", joined)
        self.assertIn("text references nonexistent bid controlNo '999999'", joined)
        self.assertIn("text references bid controlNo '172335' missing from evidenceRefs.bids", joined)

    def test_validate_per_proposal_last_verified_at_warnings_all_4_layers(self):
        tmp = self._copy_repo_tree()
        prop_path = tmp / "data/proposals.json"
        props = json.loads(prop_path.read_text(encoding="utf-8"))
        # Set one proposal's lastVerifiedAt older than all 4 layers (updatedAt stayed 2026-12-29)
        target = next(p for p in props["items"] if p["id"] == "kawajima_flood_base_ppp")
        target["lastVerifiedAt"] = "2026-12-20"
        prop_path.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

        errors, warnings, _ = validate(tmp)
        self.assertEqual(errors, [])
        w_line = next((w for w in warnings if "kawajima_flood_base_ppp" in w and "要再確認" in w), "")
        self.assertTrue(w_line, warnings)
        self.assertIn("plan kawajima:", w_line)
        self.assertIn("budgets", w_line)
        self.assertIn("bids", w_line)
        self.assertIn("council", w_line)

    def test_analyze_impact_drift_ordered_risk_council_promotion_and_queue_idempotency(self):
        before_dir = self._copy_repo_tree()
        after_dir = self._copy_repo_tree()

        # 1. Budget change + stale embedded amount drift in proposal
        p_path = after_dir / "data/proposals.json"
        props = json.loads(p_path.read_text(encoding="utf-8"))
        hidaka_p = next(p for p in props["items"] if p["id"] == "hidaka_komasho_gis")
        hidaka_p["whyNow"]["budgetBid"] += " / 旧額99,999千円"
        p_path.write_text(json.dumps(props, ensure_ascii=False), encoding="utf-8")

        bud_path = after_dir / "data/budgets.json"
        buds = json.loads(bud_path.read_text(encoding="utf-8"))
        b_hidaka = next(b for b in buds["items"] if b["cityId"] == "hidaka")
        b_hidaka["note"] = "テスト更新"
        bud_path.write_text(json.dumps(buds, ensure_ascii=False), encoding="utf-8")

        # 2. Add new bid matching urgent/nurture proposal (tokorozawa_core_city_gis) -> orderedRisk
        bids_path = after_dir / "data/bids.json"
        bids = json.loads(bids_path.read_text(encoding="utf-8"))
        bids["items"].append({
            "recordKey": "設計・調査・測量|所沢市|399999",
            "controlNo": "399999",
            "cityId": "tokorozawa",
            "category": "設計・調査・測量",
            "openDate": "2026-12-29",
            "title": "庁内横断GIS整備業務委託",
            "office": "所沢市 企画総務課",
            "winner": "テスト株式会社",
            "amount": 10000000,
        })
        bids_path.write_text(json.dumps(bids, ensure_ascii=False), encoding="utf-8")

        # 3. Promote iruma provisional council referenced by iruma_hazard_ordered -> confirmed
        idx_path = after_dir / "data/council/index.json"
        idx = json.loads(idx_path.read_text(encoding="utf-8"))
        iruma_idx = next(it for it in idx["items"] if it["id"] == "iruma_20261209_8f554c7637")
        iruma_idx["status"] = "confirmed"
        idx_path.write_text(json.dumps(idx, ensure_ascii=False), encoding="utf-8")
        ci_path = after_dir / "data/council/iruma.json"
        ci = json.loads(ci_path.read_text(encoding="utf-8"))
        next(it for it in ci["items"] if it["id"] == "iruma_20261209_8f554c7637")["status"] = "confirmed"
        ci_path.write_text(json.dumps(ci, ensure_ascii=False), encoding="utf-8")

        report = analyze_impact(load_impact_snapshot(before_dir), load_impact_snapshot(after_dir), today="2026-12-29")
        self.assertTrue(any(d["proposalId"] == "hidaka_komasho_gis" and d["sourceLayer"] == "budgets" for d in report["directImpacts"]))
        self.assertTrue(any(d["rawAmount"] == "99,999千円" for d in report["embeddedScan"]["amountDrifts"]))
        self.assertTrue(any(
            c["proposalId"] == "tokorozawa_core_city_gis" and c["sourceId"] == "399999" and c["orderedRisk"]
            for c in report["candidateImpacts"]
        ))
        self.assertTrue(any(
            d["proposalId"] == "iruma_hazard_ordered" and d["sourceId"] == "iruma_20261209_8f554c7637" and d["trigger"] == "council_confirmed"
            for d in report["directImpacts"]
        ))

        # Queue merge idempotency & preserving resolved items
        q1 = merge_review_queue(None, report, "before", "after", "2026-12-29")
        self.assertEqual(q1["schemaVersion"], 1)
        self.assertGreater(q1["summary"]["open"], 0)
        self.assertGreaterEqual(q1["summary"]["orderedRiskOpen"], 1)
        q1["items"][0]["status"] = "resolved"
        q1["items"][0]["resolvedAt"] = "2026-12-29"
        resolved_qid = q1["items"][0]["queueId"]
        q2 = merge_review_queue(q1, report, "before", "after", "2026-12-29")
        self.assertEqual(len(q1["items"]), len(q2["items"]))
        self.assertEqual(next(it for it in q2["items"] if it["queueId"] == resolved_qid)["status"], "resolved")


class MajorMinorFixesRegressionTest(unittest.TestCase):
    def test_m02_and_m04_proposal_bid_links(self):
        props = {p["id"]: p for p in json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))["items"]}
        # M-02: 387217 only on kawajima_ordered_follow
        self.assertNotIn("387217", props["kawajima_flood_base_ppp"]["evidenceRefs"]["bids"])
        self.assertIn("387217", props["kawajima_ordered_follow"]["evidenceRefs"]["bids"])
        # M-04: unrelated bids excluded
        self.assertNotIn("387413", props["iruma_master_plan"]["evidenceRefs"]["bids"])
        self.assertNotIn("387705", props["iruma_sewer_tv_gis"]["evidenceRefs"]["bids"])
        self.assertNotIn("直リンク入札2件", props["sayama_road_ordered"]["summary30"])
        self.assertNotIn("直リンク継続受注入札2件", props["sayama_road_ordered"]["confidence"]["reason"])

    def test_m06_and_m04_bids_normalization(self):
        bids = json.loads((ROOT / "data/bids.json").read_text(encoding="utf-8"))
        self.assertEqual(bids["updatedAt"], "2026-12-29")
        self.assertEqual(bids["reconciledAt"], "2026-12-29")
        by_cno = {b["controlNo"]: b for b in bids["items"]}
        self.assertEqual(by_cno["172203"]["category"], "物品")
        self.assertIn("386090", by_cno)
        self.assertEqual(by_cno["386090"]["projectNo"], "20260100049")
        self.assertNotIn("20260100049", by_cno)
        self.assertEqual(by_cno["契第16176-0号"]["contractStatus"], "CONTRACT_AMOUNT_RECORDED")
        self.assertEqual(by_cno["契第16443-0号"]["contractStatus"], "CONTRACT_AMOUNT_RECORDED")
        self.assertEqual(by_cno["市HP-20261207-PC"]["amountBasis"], "monthly")
        self.assertEqual(by_cno["173947"]["amountBasis"], "unit")
        self.assertEqual(by_cno["174318"]["amountBasis"], "unit")
        for b in bids["items"]:
            self.assertNotIn("KK402ShowAction", b["officialUrl"])
            self.assertNotIn("KF000ShowAction", b["officialUrl"])
            self.assertTrue(b.get("directLinkStatus"))
            self.assertTrue(b.get("sources"))
            self.assertTrue(b.get("participants"))
            self.assertIn(b.get("amountBasis"), {"total", "monthly", "unit", "unknown"})
            self.assertNotEqual(b.get("office"), "川島町 （政策推進課） 政策推進課")

    def test_m07_m08_m01_m03_council_plans_budgets_sources(self):
        # m-01: config/sources.json has no entryUrl note error and no null minutes/questionList
        sources = json.loads((ROOT / "config/sources.json").read_text(encoding="utf-8"))
        self.assertNotIn("entryUrl", sources.get("note", ""))
        for row in sources["councilSources"]:
            self.assertTrue(row.get("minutes"), row["cityId"])
            self.assertTrue(row.get("questionList"), row["cityId"])

        # M-08: plans.json real mayor names & budgets.json no raw UNKNOWN amount
        plans = {p["cityId"]: p for p in json.loads((ROOT / "data/plans.json").read_text(encoding="utf-8"))["items"]}
        for cid, p in plans.items():
            self.assertNotIn("現職市長", p["mayorPolicy"]["mayorName"], cid)
        budgets = {b["cityId"]: b for b in json.loads((ROOT / "data/budgets.json").read_text(encoding="utf-8"))["items"]}
        for cid, b in budgets.items():
            self.assertNotEqual(b.get("amount"), "UNKNOWN", cid)
        self.assertIn("2,106千円", budgets["hidaka"]["note"])

        # M-07, M-08, m-03: council checks
        canonical_fields = {"インフラ管理", "国土管理", "防災・減災", "環境保全", "DX・分析"}
        forbidden_debug = ("実ブラウザ", "スニペット", "VOICES", "縦書き抽出", "抽出の乱れ", "statusはprovisional維持")
        qn_only_sayama = 0
        for cid in ("kasukabe", "ageo", "iruma", "tokorozawa", "hanno", "sayama", "tsurugashima", "hidaka", "kawajima"):
            items = json.loads((ROOT / f"data/council/{cid}.json").read_text(encoding="utf-8"))["items"]
            for it in items:
                if it.get("closed") == "withdrawn":
                    self.assertEqual(it["progress"], "未確認", it["id"])
                    self.assertEqual(it["progressBucket"], "未確認", it["id"])
                self.assertNotEqual(it.get("stance"), "未確認。", it["id"])
                for pf in it.get("pascoFields") or []:
                    self.assertIn(pf, canonical_fields, it["id"])
                blob = json.dumps(
                    {k: it.get(k) for k in ("facts", "unknowns", "answerSummary", "questionSummary", "answererRole", "stance")},
                    ensure_ascii=False,
                )
                for tok in forbidden_debug:
                    self.assertNotIn(tok, blob, f"{it['id']} contains {tok}")
                if cid == "kawajima" and it.get("sessionKey") == "2026-12":
                    self.assertNotIn("オンライン検索リンクなし", blob, it["id"])
                if it.get("status") == "confirmed":
                    kinds = {s.get("kind") for s in (it.get("sources") or [])}
                    if kinds == {"question_notice"}:
                        self.assertEqual(cid, "sayama", it["id"])
                        qn_only_sayama += 1
        self.assertEqual(qn_only_sayama, 11)


class CopilotBriefMdExportTest(unittest.TestCase):
    def test_full_export_covers_39_proposals_links_separation_and_no_leaks(self):
        data = load_repo_data(ROOT)
        md = render_brief_markdown(data, generated_at="2026-12-29 14:00:00 +09:00")
        errors = check_brief_markdown(md, data)
        self.assertEqual(errors, [], f"check_brief_markdown failed: {errors}")

        # Header metadata & Copilot usage guidance
        for marker in ("生成日時", "2026-12-29 14:00:00 +09:00", "データ基準日", "使い方", "社内Copilot", "商材情報", "公開情報のみ"):
            self.assertIn(marker, md)

        # All 39 proposals & required fields present
        proposals = data["proposals"]["items"]
        self.assertEqual(len(proposals), 39)
        ordered_count = 0
        new_count = 0
        for p in proposals:
            self.assertIn(f"`{p['id']}`", md)
            self.assertIn(p["summary30"], md)
            self.assertIn(p["confidence"]["level"], md)
            self.assertIn(p["whyNow"]["planDx"], md)
            self.assertIn(p["whyNow"]["budgetBid"], md)
            for q in p.get("checkQuestions") or []:
                self.assertIn(q["text"], md)
            for u in p.get("unknowns") or []:
                self.assertIn(u, md)
            if p.get("isAlreadyOrdered") or p.get("aiState") == "ordered_follow":
                ordered_count += 1
            else:
                new_count += 1
        self.assertEqual(ordered_count, 10)
        self.assertEqual(new_count, 29)
        self.assertEqual(md.count("###### 【推測・仮説（公開情報からの整理）】"), 39)
        self.assertEqual(md.count("###### 【事実（根拠原典リンク・公開記録）】"), 39)
        self.assertEqual(md.count("【既発注分離明示】"), 9)
        self.assertIn("検討（実施決定ではない）", md)

        # All 9 municipalities & trend summaries
        for cid in CITY_IDS:
            self.assertIn(f"{CITY_NAME_MAP[cid]}（{cid}）", md)
        self.assertEqual(md.count("### 直近の議会動向サマリ【事実】"), 9)
        self.assertEqual(md.count("### 直近の入札動向サマリ【事実】"), 9)

        # Links include plan PDF #page=, council minutes, bids, budgets, and mayorPolicy has no #page=
        links = MD_LINK_RE.findall(md)
        self.assertGreater(len(links), 300)
        self.assertTrue(any("#page=" in url for _, url in links))
        for line in md.splitlines():
            if "**施政方針**:" in line:
                self.assertNotIn("#page=", line, line)

        # No forbidden tokens or internalNote leakage
        for tok in ("旧記載", "削除推奨", "既発注除外", "【2026-12-28判断】", "12/20新規"):
            self.assertNotIn(tok, md)
        for p in proposals:
            inote = str(p.get("internalNote") or "").strip()
            if len(inote) >= 8:
                self.assertNotIn(inote, md, p["id"])

    def test_cli_city_output_and_invalid_city(self):
        with tempfile.TemporaryDirectory(prefix="brief_md_") as tmp:
            out_path = pathlib.Path(tmp) / "sub" / "ageo.md"
            r_ok = subprocess.run(
                [sys.executable, "scripts/export_brief_md.py", "--city", "ageo", "--output", str(out_path), "--check"],
                cwd=ROOT, capture_output=True, text=True,
            )
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr + r_ok.stdout)
            text = out_path.read_text(encoding="utf-8")
            self.assertIn("上尾市（ageo・7仮説）", text)
            self.assertIn("`ageo_gis_ordered`", text)
            self.assertIn("`ageo_sewer_tablet_link`", text)
            self.assertIn("`ageo_hazard_ordered`", text)
            self.assertIn("`ageo_it_rpa_gis_link`", text)
            self.assertNotIn("`kasukabe_2027_infra`", text)
            self.assertNotIn("`iruma_master_plan`", text)

            r_bad = subprocess.run(
                [sys.executable, "scripts/export_brief_md.py", "--city", "unknown_city"],
                cwd=ROOT, capture_output=True, text=True,
            )
            self.assertNotEqual(r_bad.returncode, 0)


    def test_committed_check_questions_have_stable_ids(self):
        proposals = json.loads((ROOT / "data/proposals.json").read_text(encoding="utf-8"))["items"]
        self.assertEqual(len(proposals), 39)
        seen_ids = set()
        total_q = 0
        for p in proposals:
            pid = p["id"]
            qs = p.get("checkQuestions")
            self.assertIsInstance(qs, list, pid)
            for idx, q in enumerate(qs, 1):
                self.assertIsInstance(q, dict, f"{pid}[{idx}]")
                expected_id = f"{pid}_q{idx:02d}"
                self.assertEqual(q.get("id"), expected_id)
                self.assertNotIn(q["id"], seen_ids)
                seen_ids.add(q["id"])
                self.assertIsInstance(q.get("text"), str)
                self.assertTrue(q["text"].strip(), expected_id)
                total_q += 1
        self.assertEqual(total_q, 71)

    def test_validate_rejects_invalid_check_questions(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="cq_test_"))
        shutil.copytree(ROOT / "data", tmp / "data")
        shutil.copytree(ROOT / "state", tmp / "state")
        shutil.copytree(ROOT / "config", tmp / "config")
        self.addCleanup(shutil.rmtree, tmp, True)

        prop_path = tmp / "data/proposals.json"
        data = json.loads(prop_path.read_text(encoding="utf-8"))
        data["items"][0]["checkQuestions"][0] = "legacy string question"
        data["items"][0]["checkQuestions"][1]["id"] = ""
        data["items"][0]["checkQuestions"][2]["text"] = "   "
        data["items"][1]["checkQuestions"][0]["id"] = data["items"][1]["checkQuestions"][1]["id"]
        prop_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("must be an object with id and text", joined)
        self.assertIn("invalid or missing id", joined)
        self.assertIn("text must be a non-empty string", joined)
        self.assertIn("duplicate id", joined)


class ProductKeywordsLedgerTest(unittest.TestCase):
    def _copy_repo_tree(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="pk_test_"))
        shutil.copytree(ROOT / "data", tmp / "data")
        shutil.copytree(ROOT / "state", tmp / "state")
        shutil.copytree(ROOT / "config", tmp / "config")
        self.addCleanup(shutil.rmtree, tmp, True)
        return tmp

    def test_committed_product_keywords_counts_and_integrity(self):
        pk_path = ROOT / "config/product-keywords.json"
        data = json.loads(pk_path.read_text(encoding="utf-8"))
        self.assertEqual(data["schemaVersion"], 1)
        items = data["items"]
        self.assertEqual(data["count"], 221)
        self.assertEqual(len(items), 221)
        self.assertEqual(data["source"]["rawRows"], 246)
        self.assertEqual(data["source"]["uniqueItems"], 221)
        self.assertNotIn("regularItems", data["source"])
        self.assertNotIn("referenceItems", data["source"])

        self.assertEqual(len(data["categories"]), 10)
        self.assertNotIn("参考", data["categories"])
        self.assertFalse(any("参考" in it["categories"] for it in items))

        by_id = {it["id"]: it for it in items}
        self.assertEqual(by_id["pk_214"]["name"], "文化財の実測・資料整理")
        self.assertEqual(by_id["pk_214"]["categories"], ["その他"])
        self.assertEqual(sum(1 for it in items if "その他" in it["categories"]), 55)
        self.assertEqual(sum(len(it["categories"]) for it in items), 259)

        self.assertEqual(sum(1 for it in items if it["officialListed"]), 75)
        self.assertEqual(sum(1 for it in items if not it["officialListed"]), 146)
        self.assertEqual(sum(1 for it in items if len(it["categories"]) > 1), 34)

        ids = [it["id"] for it in items]
        names = [it["name"] for it in items]
        self.assertEqual(len(set(ids)), 221)
        self.assertEqual(len(set(names)), 221)

        by_name = {it["name"]: it for it in items}
        self.assertEqual(
            by_name["統合型GISの導入・更新"]["categories"],
            ["道路・交通", "固定資産・地籍", "GIS・情報システム"],
        )
        self.assertEqual(
            by_name["流域治水対策の検討"]["categories"],
            ["上下水道", "河川・砂防", "防災"],
        )
        self.assertEqual(
            by_name["インフラ包括管理の導入検討"]["categories"],
            ["道路・交通", "公共施設・資産", "その他"],
        )

        prio_counts = {"重点": 0, "通常": 0, "対象外": 0}
        for it in items:
            self.assertIn(it["priority"], prio_counts, it["id"])
            prio_counts[it["priority"]] += 1
            self.assertTrue(it["keywords"], it["id"])
            self.assertTrue(it["source"]["origin"].strip(), it["id"])
            self.assertTrue(it["source"]["permission"].strip(), it["id"])
            self.assertRegex(it["source"]["retrievedAt"], r"^\d{4}-\d{2}-\d{2}$", it["id"])
        self.assertEqual(prio_counts, {"重点": 62, "通常": 130, "対象外": 29})

        for new_id in ("pk_215", "pk_216", "pk_217", "pk_218", "pk_219", "pk_220", "pk_221"):
            self.assertIn(new_id, by_id)
            self.assertEqual(by_id[new_id]["priority"], "重点")
            self.assertFalse(by_id[new_id]["officialListed"])
            self.assertIn("自社入札実績由来", by_id[new_id]["source"]["origin"])

        bids = json.loads((ROOT / "data/bids.json").read_text(encoding="utf-8"))["items"]
        matched_bids = sum(1 for b in bids if match_product_keywords(b["title"], items))
        self.assertEqual(matched_bids, 45)
        self.assertEqual(len(bids), 70)

    def test_validate_rejects_product_keywords_schema_errors(self):
        tmp = self._copy_repo_tree()
        pk_path = tmp / "config/product-keywords.json"
        data = json.loads(pk_path.read_text(encoding="utf-8"))
        data["count"] = 999
        data["items"][1]["id"] = data["items"][0]["id"]
        data["items"][2]["name"] = data["items"][0]["name"]
        data["items"][3]["keywords"] = []
        data["items"][4]["keywords"].extend(["測量", "GIS", data["items"][4]["keywords"][0]])
        data["items"][5]["priority"] = "最優先"
        data["items"][6]["officialListed"] = "有"
        data["items"][7]["categories"] = ["未知分類", "参考"]
        data["items"][8]["source"]["retrievedAt"] = "2026-99-99"
        data["items"][9]["source"]["permission"] = ""
        pk_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        errors, _, _ = validate(tmp)
        joined = "\n".join(errors)
        self.assertIn("product_keywords: count (999) != actual (221)", joined)
        self.assertIn("duplicate id", joined)
        self.assertIn("duplicate name", joined)
        self.assertIn("keywords must be a non-empty list", joined)
        self.assertIn("overly generic keyword forbidden '測量'", joined)
        self.assertIn("overly generic keyword forbidden 'GIS'", joined)
        self.assertIn("duplicate keyword", joined)
        self.assertIn("priority must be one of", joined)
        self.assertIn("officialListed must be boolean", joined)
        self.assertIn("invalid category '未知分類'", joined)
        self.assertIn("invalid category '参考'", joined)
        self.assertIn("source.retrievedAt must be a valid ISO date", joined)
        self.assertIn("source.permission must be a non-empty string", joined)

    def test_keyword_matching_normalization_and_priority_filter(self):
        data = json.loads((ROOT / "config/product-keywords.json").read_text(encoding="utf-8"))
        items = data["items"]

        # Full-width/half-width normalization
        m_forest = match_product_keywords("森林クラウド（森林ＧＩＳ）システム更新業務委託", items)
        self.assertTrue(any(m["name"] == "森林台帳・GISシステムの整備" for m in m_forest), m_forest)

        # Multiple item hits
        m_multi = match_product_keywords("令和８年度航空写真作成及び家屋図更新等業務委託", items)
        matched_names = {m["name"] for m in m_multi}
        self.assertIn("航空写真撮影・オルソ画像作成", matched_names)
        self.assertIn("家屋の経年異動判読", matched_names)

        # Non-matching / no false positives
        self.assertEqual(match_product_keywords("自動体外式除細動器（AED）賃貸借（長期継続契約）", items), [])
        self.assertEqual(match_product_keywords("公共下水道汚水管埋設地盤変動影響事前調査（R8）業務委託", items), [])

        # Priority exclusion filter
        custom = [dict(it) for it in items]
        for it in custom:
            if it["name"] == "森林台帳・GISシステムの整備":
                it["priority"] = "対象外"
        m_excl = match_product_keywords("森林クラウド（森林ＧＩＳ）システム更新業務委託", custom)
        self.assertFalse(any(m["name"] == "森林台帳・GISシステムの整備" for m in m_excl))
        m_incl = match_product_keywords(
            "森林クラウド（森林ＧＩＳ）システム更新業務委託", custom, include_excluded=True
        )
        self.assertTrue(any(m["name"] == "森林台帳・GISシステムの整備" for m in m_incl))


if __name__ == "__main__":
    unittest.main()
