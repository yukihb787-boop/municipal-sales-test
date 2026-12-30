# ランブック: 予算・計画・施政方針データ更新

## 1. 目的・周期・対象
- **目的**: 9自治体の予算（当初・補正）および総合計画・DX計画・施政方針の原典URL・ページ特定・事業内訳を最新化する。
- **周期**:
  - 予算（`data/budgets.json`）: 年4回（当初予算＋6月・9月・12月・3月補正公表時、`cadenceDays: 92`）
  - 計画・施政方針（`data/plans.json`）: 年1回＋改訂検知時（施政方針は例年2月ごろ、`cadenceDays: 183`）
- **対象ファイル**: `data/budgets.json`, `data/plans.json`, `data/manifest.json`,（計画URL変更に伴う場合のみ `data/proposals.json` の `planSources`）

## 2. 所要時間目安（実測前の概算）
| フェーズ | 目安 | 備考 |
|---|---:|---|
| 公式PDF・議案ページの特定（実ブラウザ） | 45〜90分 | 補正予算・改訂計画の本数依存 |
| `budgets.json` / `plans.json` 更新・頁特定 | 30〜60分 | 画像PDFは未確認明記 |
| 検証・差分レポート | 10〜15分 | `validate_data.py` でURL・頁整合確認 |
| PR作成・レビュー | 10分 | |
| **合計** | **約1.5〜2.5時間** | 今後実測で校正 |

## 3. 不変条件
- 公開情報のみ。`comprehensivePlan`, `dxPlan`, `mayorPolicy` の `url` / `pdfUrl` に**自治体トップページを代用しない**（`validate_data.py` がエラー化）。
- `mayorPolicy`（施政方針）は**リンクのみ**（`planSources` で `pdfPage` / `printedPage` を指定しない）。
- `url` または `pdfUrl` が `null` の場合は、`verificationNote` に未取得・未特定理由を必ず記載する。
- 金額は原典記載単位のまま（千円・円を推測で換算・合算しない）。画像PDF等で個別増減が読めない場合は「未確認」と明記する。
- 議案提出と可決（議決）を区別する。

## 4. 手順

### A. 予算更新（`data/budgets.json`）
1. 対象自治体の公式財政ページから、当初予算・最新補正予算の公式URL（HTMLまたはPDF）を確認する。
2. `sources[]` に公式URL・種別・ラベルおよびテキスト抽出可否 `pdfTextStatus`（`text` / `image_pdf` / `split_unverified`）を登録し、PDF本文から直接照合できた事業単位内訳を `items[]`（任意で `quote` 40文字以内）に追加する。
3. 議決状況（原案可決／提出中／未確認）と金額単位を確認し、陳腐化した記述（例:「議決未確認」等）を更新する。
4. `status`（`VERIFIED` / `NEEDS_REVALIDATION` / `UNVERIFIED_CANDIDATE` / `UNKNOWN`）と `updatedAt` を更新する。

### B. 計画・施政方針更新（`data/plans.json`）
1. 新規・改訂された総合計画、DX推進計画、都市計画マスタープラン、令和X年度施政方針の公式ページ・PDFを確認する。
2. `retrievedAt`（ISO日付）を更新し、PDFがない・HTMLのみの資料は `pdfUrl: null`＋`verificationNote` で明示する。
3. 仮説が参照する計画PDFが差し替わった場合は、`proposals.json` の `planSources[].pdfPage` / `printedPage` / `quote`（40文字以内）を再照合する（自動変更は最小限にし、内容変更は `docs/runbook-proposals.md` で人の判断を経る）。あわせて同一自治体の `budgets.json` と `proposals.json` の `planSources` を再照合チェックリストとして確認する。
4. PDF差し替え・年度更新時は `python3 scripts/verify_plan_pages.py --pdf-dir <dir> --include-budgets --strict`（または `--pdf-map <map.json>` / `--fetch`）を実行し、計画および予算明細のページズレを検査する（`quote` 未指定の予算明細は事業名＋金額によるフォールバック照合、画像PDFは `unverifiable_image_pdf` として明示記録。外部PDF取得を伴うためGitHub Actions CIでは実行しない）。

### C. manifest同期・仮説波及キュー起票
- `python3 scripts/sync_manifest.py` を実行して `data/manifest.json` の `layers.budgets` / `layers.plans` の `updatedAt`・`count` および `generatedAt` を統一同期する。
- 次を実行して予算金額変更・計画差し替え・`mayorPolicy.status` 変更が影響する仮説および本文埋め込み金額ドリフト候補を `state/proposal-review-queue.json` に起票する（`proposals.json` の内容判断は `docs/runbook-proposals.md` に従い人が実施）。
  ```bash
  python3 scripts/analyze_impact.py --base HEAD --target WORKTREE --write-queue
  ```

## 5. Antigravity依頼文例
- 推奨モデル: PDF確認・事業行照合は `gemini-helium-high`、スキーマ変更や横断整合修正は `gemini-pro-orchestrator-neon`

```text
【目的】対象自治体の予算（当初/補正）または計画・施政方針の公式原典URL・事業内訳・確認日を更新する。
【対象】自治体: <cityId一覧> / レイヤー: <budgets|plans>
【完了条件】
- 市トップページの代用禁止。url/pdfUrl が null なら verificationNote を必須記載
- 金額は原典記載単位のまま。画像PDF・未公表箇所は「未確認」と明記
- 提出中と議決済を区別する
- mayorPolicy はリンクのみ（planSources で pdfPage/printedPage を付けない）
- data/manifest.json を同期し、validate_data.py / unittest / test_ui_critical_fixes.mjs / diff_report.py がPASS
- push/PR/マージ禁止。最終報告はJSONのみ（追加URL数、items[]増減、未特定残件、未検証点）
```

## 6. 検証コマンド・ベースライン更新手順
```bash
python3 scripts/validate_data.py
python3 -m unittest discover -s tests -v
node tests/test_ui_critical_fixes.mjs
python3 scripts/check_freshness.py
python3 scripts/diff_report.py --base HEAD --target WORKTREE
python3 scripts/analyze_impact.py --base HEAD --target WORKTREE
python3 scripts/export_brief_md.py --check
# PDFページ検証（計画・予算フォールバック照合。CI対象外、ローカルPDFまたは --fetch 利用）
# python3 scripts/verify_plan_pages.py --pdf-dir <dir> --include-budgets --strict
# python3 scripts/verify_plan_pages.py --pdf-map <map.json> --include-budgets --strict
# 必要に応じて再生成: python3 scripts/export_brief_md.py -o /path/to/copilot_brief_all.md
```
- 計画・予算のレコード数は通常9自治体固定のため減少しない。意図的な変更で減少する場合は人の承認後に `--update-baseline --reason "<理由>"` を実行する。

## 7. PR手順
1. PRテンプレートを記入し、`diff_report.py` のMarkdown出力を貼付する。
2. 追加・更新した公式URL、事業内訳件数、未特定・画像PDF等の残件、仮説 `planSources` への影響を明記する。
3. 自動push/マージは禁止。人の承認後にマージする。
