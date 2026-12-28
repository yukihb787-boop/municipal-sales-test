import json
import pathlib
import subprocess
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from build_council_data import INDEX_FIELDS, PUBLIC_FIELDS, convert  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()
