import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from build_council_data import INDEX_FIELDS, PUBLIC_FIELDS, convert  # noqa: E402
from build_ledger import build_ledger  # noqa: E402
from diff_report import compute_diff, load_snapshot_from_dir, render_markdown  # noqa: E402
from validate_data import validate  # noqa: E402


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
        self.assertEqual(sum(counts.values()), 18)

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
        props["items"][0]["aiState"] = "ordered_follow"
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


if __name__ == "__main__":
    unittest.main()
