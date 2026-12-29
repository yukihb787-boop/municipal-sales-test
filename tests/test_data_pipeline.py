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


if __name__ == "__main__":
    unittest.main()
