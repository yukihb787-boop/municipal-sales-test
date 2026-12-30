# ランブック: 議会データ更新

## 1. 目的・周期・対象
- **目的**: 埼玉県内9自治体の一般質問・答弁記録を更新し、収集台帳（`state/collection-ledger.json`）で取得漏れ・未公表・取得失敗を明示管理する。
- **周期**:
  - 本収集: 定例会ごと（3月・6月・9月・12月）
  - 未確認再確認: 週1回（`nextCheckAt` が到来した `pending_publication` / `partial` / `fetch_error` セル）
- **対象ファイル**: `data/council/index.json`, `data/council/<cityId>.json`, `data/manifest.json`, `state/collection-ledger.json`, `config/sessions.json`, `config/known-gaps.json`, `state/validation-baseline.json`（意図的減少時のみ）
- **関連文書**: `docs/council-data-schema.md`, `docs/update-pipeline.md`, `config/sources.json`

## 2. 所要時間目安（実測前の概算）
| フェーズ | 目安 | 備考 |
|---|---:|---|
| 対象セル抽出・母集団確認 | 10〜20分 | 9自治体全体 |
| 会議録・通告確認（実ブラウザ） | 60〜150分 | 大規模会期（例: 250件規模）の場合。系統別に分割 |
| 変換・台帳更新・検証・差分生成 | 10〜15分 | スクリプト実行含む |
| PR作成・レビュー | 10〜15分 | 差分レポート貼付 |
| **合計** | **約1.5〜3.5時間**（週次再確認は20〜45分） | 今後実測で校正 |

## 3. 不変条件
- 公開情報のみ。答弁本文を読めたものだけ `confirmed`。質問内容までは `provisional`、題名のみは `unknown`。
- 既存 `id`（`*_undated_*` 20件含む）は変更しない。日付判明時も `meetingDate` のみ更新する。
- 質問取り下げ・取り消し・取り止めは `closed: "withdrawn"` で閉じ、未確認の追跡対象から外す。
- 会議録未公表は `pending_publication`、取得失敗は `fetch_error`（直前データ保持）として記録する。
- 推測でURLや日付を補わない。`git push` / PR / マージは人の承認後に行う。

## 4. 手順
1. **期限到来セルの確認**: `state/collection-ledger.json` から `nextCheckAt <= 本日` かつ `state != "complete"` のセルを抽出する（例: `ageo/2026-12` は年末年始停止 2026-12-29〜2027-01-04 を回避して `2027-01-05` 以降）。
2. **母集団件数の確認**: `config/sources.json` の各自治体公式ページ・質問通告一覧を開き、母集団件数（`populationCount`）を確認する。
3. **会議録本文の確認**: JS必須システム（`ssp.kaigiroku.net` 等、非ブラウザ503）は実ブラウザで確認する。到達できた `confirmed` 項目は `sources[]` に `kind: "minutes"` の本文URLを記録する。
4. **自治体×会期の部分差分マージ（公開正本更新）**: `docs/council-data-schema.md` に従いパッチJSONを作成し、`patch_council_session.py` で対象セルのみ更新する（他自治体・他会期・手修正フィールドを消さない。`officialUrl` 更新時は旧通告URLを `sources[]` へ自動退避し、`sources[]` はURL単位で和集合マージされる。既存の `provisional`/`unknown` を `confirmed` へ昇格する際は `--require-id` での明示ID指定を推奨）。
   ```bash
   python3 scripts/patch_council_session.py \
     --city sayama --session 2026-09 --input patch.json --dry-run
   python3 scripts/patch_council_session.py \
     --city sayama --session 2026-09 --input patch.json
   ```
   > 外部一括JSONからの互換変換を行う場合のみ `scripts/build_council_data.py <source.json>` を使用する。
5. **台帳への試行記録反映**: 新会期は `config/sessions.json` 追記または `--add-session YYYY-MM` で先行生成（`not_attempted`）する。`build_ledger.py` は排他ロック＋原子的置換で並列実行安全かつ `--attempt-id`（または内容シグネチャ）で冪等。母集団未確認のまま `complete` にならず `complete_unverified_population` として区別される。
   ```bash
   # 例: 正常に母集団・取得件数を確認した場合
   python3 scripts/build_ledger.py --record-attempt \
     --city kasukabe --session 2026-12 \
     --population 42 --fetched 39 --checked-at 2027-01-05 --next-check 2027-01-12 \
     --attempt-id 2027-01-05-kasukabe-1

   # 例: 取得失敗した場合（既存データは保持し fetch_error を記録。未収集新会期も可）
   python3 scripts/build_ledger.py --record-attempt \
     --city sayama --session 2027-03 \
     --checked-at 2027-03-01 --fetch-error "503一時停止" --error-code HTTP_503 \
     --error-url "https://sayama.gijiroku.com/"

   # 例: 並列収集した自治体別JSONを一括マージ
   python3 scripts/build_ledger.py --merge-attempts-dir /path/to/attempt_jsons/
   ```
   既知ギャップが解消した場合は `config/known-gaps.json` から対象エントリを削除し、`python3 scripts/build_ledger.py` を再実行する。
6. **差分レポート確認・仮説影響キュー起票・検証**:
   ```bash
   python3 scripts/diff_report.py --base HEAD --target WORKTREE
   python3 scripts/analyze_impact.py --base HEAD --target WORKTREE --write-queue
   ```
   削除・`confirmed` 減少がないこと、営業仮説が参照する議会ID（`evidenceRefs.councils`）が消えていないこと、新規 `confirmed` 答弁の影響候補が `state/proposal-review-queue.json` に起票されたことを確認する。

## 5. Antigravity依頼文例
- 推奨モデル: 大量収集・照合は `gemini-helium-high`（自治体別の並列可）、変換・スクリプト修正を含む場合は `gemini-pro-orchestrator-neon`

```text
【目的】対象自治体の議会定例会データ（会議録・通告）を更新し、台帳へ試行記録を残す。
【対象】自治体: <cityId一覧> / 会期: <YYYY-MM>
【完了条件】
- 答弁本文を読めたものだけ confirmed とし、sources[] に種別付きURL（https優先）を保持
- 既存ID（undated ID含む）を変更しない
- patch_council_session.py（自治体×会期部分マージ）と build_ledger.py --record-attempt で公開JSON・台帳を更新
- validate_data.py / unittest / test_ui_critical_fixes.mjs / diff_report.py がPASS
- push/PR/マージ禁止。最終報告はJSONのみ（件数前後、confirmed増減、残未確認、fetch_error、未検証点）
```

## 6. 検証コマンド・ベースライン更新手順
```bash
python3 scripts/build_ledger.py --check
python3 scripts/sync_manifest.py --check
python3 scripts/check_pwa_cache.py --base HEAD --target WORKTREE
python3 scripts/validate_data.py
python3 -m unittest discover -s tests -v
node tests/test_ui_critical_fixes.mjs
python3 scripts/check_freshness.py
python3 scripts/diff_report.py --base HEAD --target WORKTREE
python3 scripts/analyze_impact.py --base HEAD --target WORKTREE
python3 scripts/export_brief_md.py --check
# 必要に応じて再生成: python3 scripts/export_brief_md.py -o /path/to/copilot_brief_all.md
```
- **意図的な件数減少がある場合**: 削除理由をPR本文に記載し、人の承認を得たうえで次を実行する。
  ```bash
  python3 scripts/validate_data.py --update-baseline --reason "例: 重複登録1件を公式確認の上で統合（#PR番号）"
  ```

## 7. PR手順
1. `.github/pull_request_template.md` に沿って変更種別・件数前後・不変条件・検証チェックリストを記入する。
2. `python3 scripts/diff_report.py --base main --target HEAD`（または比較対象ブランチ）のMarkdown出力をPR本文へ貼付する。
3. 削除候補・`fetch_error`・未検証URL・営業仮説への影響（答弁公開後の見直しキュー）を明記する。
4. 自動push/マージは禁止。人のレビュー・承認後にマージする。
