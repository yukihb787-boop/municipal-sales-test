## 変更種別
- [ ] 議会データ（`data/council/`）
- [ ] 入札データ（`data/bids.json`）
- [ ] 予算データ（`data/budgets.json`）
- [ ] 計画・施政方針データ（`data/plans.json`）
- [ ] 営業仮説データ（`data/proposals.json`）
- [ ] UI・スクリプト・CI・ドキュメント（`index.html`, `assets/`, `sw.js`, `scripts/`, `.github/`）

## 変更サマリー
<!-- 目的・対象自治体・変更点を簡潔に記載 -->

### 件数前後（データ変更時）
| 項目 | 変更前 | 変更後 | 備考 |
|---|---:|---:|---|
| 計画・施政方針（`plans`） | | | |
| 予算（`budgets`） | | | |
| 入札（`bids`） | | | |
| 営業仮説（`proposals`） | | | |
| 議会（`council` 総数） | | | |
| 議会（`confirmed` 件数） | | | |

## 不変条件チェックリスト
- [ ] 公開情報のみで構成されている（非公開情報・個人情報・社内機密なし）
- [ ] 既発注・落札済み案件は新規提案候補から分離されている（`isAlreadyOrdered` / `ordered_follow`）
- [ ] 未確認事項・取得例外を明示し、推測でURLや事実を補っていない
- [ ] 「検討」を実施決定と誤認させる表現になっていない
- [ ] 入札金額は記載値のまま（単位・税区分を混在させて合算・換算していない）
- [ ] `localStorage` 保存キー（`msl_v254_*`）を維持している
- [ ] 内部修正メモ・除外履歴を通常表示文に混入していない（`internalNote` / 折りたたみ「データ検証注記」へ分離）

## 検証チェックリスト
- [ ] `node --check assets/app.js && node --check sw.js && node --check tests/test_ui_critical_fixes.mjs`
- [ ] `python3 scripts/validate_data.py`
- [ ] `python3 scripts/build_ledger.py && git diff --exit-code state/collection-ledger.json`
- [ ] `python3 -m unittest discover -s tests -v`
- [ ] `node tests/test_ui_critical_fixes.mjs`
- [ ] `python3 scripts/check_freshness.py`
- [ ] `python3 scripts/analyze_impact.py --base HEAD --target WORKTREE`（原典更新時は `--write-queue` で `state/proposal-review-queue.json` 更新を確認）
- [ ] アプリシェル変更時（`index.html` / `assets/` / `sw.js`）は `sw.js` の `VERSION` を更新した

## 削除候補・未検証事項・人判断が必要な事項
<!-- 削除・差し替え候補、自動検証できなかった項目（実ブラウザ確認等）、人判断待ち事項を記載 -->
- 削除候補: なし / あり（詳細）
- 未検証事項:
- 人判断が必要な事項:
