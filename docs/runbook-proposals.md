# ランブック: 営業仮説の見直し

## 1. 目的・周期・対象
- **目的**: 議会・入札・予算・計画の更新結果を踏まえ、営業仮説（`data/proposals.json`）の区分・`summary30`・`confidence`・`lastVerifiedAt`・`evidenceRefs` を人の判断で更新する。
- **周期**: 月1回＋重要イベント時（大型入札落札・定例会答弁公表など、`cadenceDays: 31`）
- **対象ファイル**: `data/proposals.json`, `data/manifest.json`, `state/proposal-review-queue.json`, `state/proposal-review-summary.json`, `state/proposal-source-snapshots.json`, `state/validation-baseline.json`（廃止・統合等で件数が減る場合のみ）

## 2. 所要時間目安（実測前の概算）
| フェーズ | 目安 | 備考 |
|---|---:|---|
| 影響判定キュー確認（最新入札・議会・予算） | 20〜30分 | `validate_data.py` の日付ズレWARNも確認 |
| 人の判断（既発注切替・確度見直し・廃止候補） | 20〜40分 | |
| JSON更新（`summary30`, `confidence`, `evidenceRefs` 等） | 20〜30分 | |
| 検証・UI確認・差分レポート・PR作成 | 15〜20分 | |
| **合計** | **約75〜120分** | 今後実測で校正 |

## 3. 不変条件・確度（`confidence`）基準
- 営業仮説はデータ更新だけで自動変更せず、必ず人の判断を経る。
- 既発注・落札済み案件は新規提案候補から分離する（`isAlreadyOrdered: true`, `aiState: "ordered_follow"`）。
- 「検討」を実施決定と誤認させる表現を書かない。未確認事項は `unknowns` および `summary30` に明記する。
- 内部修正履歴（「旧記載」「削除推奨」「既発注除外」等）は `internalNote` へ分離し、`summary30` / `confidence.reason` / `whyNow.budgetBid` 等の通常表示文に混入しない。
- `evidenceRefs.bids` には入札の `recordKey` を用い、`UNVERIFIED` や実在未確認フラグ付き入札を紐付けない。
- **新規仮説IDの命名規約**: 新規追加する仮説の `id` には状態語（`_ordered`, `_urgent`, `_nurture`, `_follow` 等）を含めず、`<cityId>_<domain>` 形式とする（状態は `aiState` / `isAlreadyOrdered` で表現する）。既存の6件（`ageo_gis_ordered`, `iruma_road_ordered`, `sayama_road_ordered`, `iruma_hazard_ordered`, `ageo_hazard_ordered`, `kawajima_ordered_follow`）は端末 `localStorage`（`msl_v254_user_notes`）のキー互換維持のため、人の明示的な移行判断なしに変更しない。

### 確度（`confidence.level`）の保守判定基準（推測で上げない）
| レベル | 目安基準 |
|---|---|
| **高** | 計画PDF頁特定（または直接的な既発注入札裏付け）＋入札・確定議会（または予算）が複数軸で直接整合し、主要な未確認事項が次年度予算額程度に限られる。 |
| **中** | 複数軸の公式根拠はあるが、予算未紐付け・議会根拠が古い/少ない・入札ポータルトップ止まり・次工程時期未確認などの弱点が残る。 |
| **低** | 施政方針未取得（`UNACQUIRED`）、計画PDF頁特定なし、参照議会が `provisional`（答弁未確認）、または仮説の核心（GIS/台帳連携等）に直接記載がない。 |

## 4. 手順
1. **見直しキュー・更新差分の確認**: `state/proposal-review-queue.json` の未処理項目（`open` / `in_review`）および `python3 scripts/analyze_impact.py --base HEAD --target WORKTREE` の出力を確認する。あわせて `validate_data.py` の全4原典×仮説個別 `lastVerifiedAt` 警告を確認する。
2. **既発注チェック**: 新規落札された案件（`orderedRisk: true`）が `urgent` / `nurture` 仮説の対象業務そのものであれば、`ordered_follow`（`isAlreadyOrdered: true`）への切替案を人に確認する。
3. **根拠リンク更新**: 新規の `confirmed` 議会・入札・予算・計画を `evidenceRefs` と `planSources` に反映する（`mayorPolicy` は頁指定禁止、`quote` は40文字以内）。予算は `budgets.items[].proposalIds` と `evidenceRefs.budgets` の双方向一致を守る。計画PDFが差し替わった場合は、必要に応じ手動検証CLI `scripts/verify_plan_pages.py`（CI対象外）でページズレを確認する。
4. **関連14フィールドの連動確認・30秒サマリ・確度・最終確認日の更新**:
   - 見直し対象: `aiState` / `isAlreadyOrdered`, `title`, `policyBasis.{status,policySummary,connectionNote}`, `whyNow.{planDx,budgetBid}`, `summary30`, `confidence.{level,reason}`, `checkQuestions[]`, `unknowns[]`, `officialUrl`, `evidenceRefs`, `planSources[]`, `internalNote`, `lastVerifiedAt`。
   - `checkQuestions[]` は `{ id, text }` の安定ID形式（例: `<proposalId>_q01`）とし、端末 `localStorage` のチェック状態は `id` で保持される。並び替え・文言修正時は `id` を維持し、新規追加時は仮説ID＋未使用連番を付与する（削除した `id` は再利用しない）。
   - `summary30`: なぜ今か・根拠の柱・確認すべきことを2〜3文で記載。
   - `confidence`: 上記基準表に従い `level` と具体的な `reason` を記載。
   - `lastVerifiedAt`: 実際に根拠を再照合した日付（ISO日付）を設定。未再確認の仮説は日付を推測で上げない。
5. **見直しキューのクローズ**: 反映・判断が完了した項目のみ `state/proposal-review-queue.json` で `status: "resolved"`（見送りは `"dismissed"`）へ変更し、`resolvedAt` と `resolutionNote` を記録する。
6. **廃止候補の扱い**: 計画根拠が失われた・重複統合された仮説は、勝手に消さず人の承認を得たうえで `exceptions[]` に `id`, `title`, `abolishedAt`, `reason` を記録して移す。
7. **`updatedAt` / `sourceSnapshot` / `manifest.json` 同期**: 全体再審査完了時のみ `proposals.json` の `updatedAt` を更新し、人の判断を経た根拠変更の反映後に `python3 scripts/sync_source_snapshots.py --write` で `state/proposal-source-snapshots.json` を同期し、`python3 scripts/sync_manifest.py` で `manifest.json` を統一同期する。
8. **社内Copilot用MDの再生成・検証**: 更新後に以下を実行し、必要に応じ `-o <出力パス>`（全自治体）または `--city <cityId> -o <出力パス>`（自治体別）で再生成する（公開情報のみ・`internalNote` 除外・既発注分離を自動検査）。
   ```bash
   python3 scripts/sync_source_snapshots.py --check
   python3 scripts/export_brief_md.py --check
   # 計画・予算PDF差し替え時の手動ページズレ検証（CI対象外）
   # python3 scripts/verify_plan_pages.py --pdf-dir <dir> --include-budgets --strict
   ```

## 5. Antigravity依頼文例
- 推奨モデル: 仮説見直し案の作成・JSON反映は `gemini-pro-orchestrator-neon`、敵対的レビューは `claude-sonnet-5-5-high`

```text
【目的】直近の議会・入札・予算・計画更新に基づき、営業仮説の更新案を data/proposals.json に反映する。
【対象仮説】<proposalId一覧 または 全件（data/manifest.json の proposals.count 基準）>
【完了条件】
- 既発注分離（isAlreadyOrdered / ordered_follow）と「検討≠実施決定」を維持
- 全件に summary30（2〜3文）、confidence（高/中/低＋理由、推測で上げない）、lastVerifiedAt を設定
- 内部修正履歴は internalNote のみに置き、通常表示文に混入しない
- evidenceRefs にフラグ付き入札を含めない。planSources の quote は40文字以内
- 廃止・統合が必要な場合は勝手に削除せず「人の判断待ち」として報告
- validate_data.py / unittest / test_ui_critical_fixes.mjs / diff_report.py がPASS
- push/PR/マージ禁止。最終報告はJSONのみ（状態遷移、確度変更、未確認点、人判断事項）
```

## 6. 検証コマンド・ベースライン更新手順
```bash
python3 scripts/validate_data.py
python3 scripts/build_ledger.py --check
python3 scripts/sync_manifest.py --check
python3 scripts/check_pwa_cache.py --base HEAD --target WORKTREE
python3 -m unittest discover -s tests -v
node tests/test_ui_critical_fixes.mjs
python3 scripts/check_freshness.py
python3 scripts/diff_report.py --base HEAD --target WORKTREE
python3 scripts/analyze_impact.py --base HEAD --target WORKTREE
python3 scripts/sync_source_snapshots.py --check
python3 scripts/export_brief_md.py --check
# 計画・予算PDF差し替え時の手動ページズレ検証（CI対象外）
# python3 scripts/verify_plan_pages.py --pdf-dir <dir> --include-budgets --strict
# 例: 全自治体または自治体別のCopilot用MDを再生成
# python3 scripts/export_brief_md.py -o /path/to/copilot_brief_all.md
# python3 scripts/export_brief_md.py --city ageo -o /path/to/copilot_brief_ageo.md
```
- **廃止・統合による意図的な件数減少がある場合**: 人の承認後に `exceptions[]` へ記録したうえで次を実行する。
  ```bash
  python3 scripts/validate_data.py --update-baseline --reason "例: 仮説Xをexceptionsへ移行（#PR番号）"
  ```

## 7. PR手順
1. PRテンプレートを記入し、`diff_report.py` のMarkdown出力（`aiState` / `confidence.level` の状態遷移含む）を貼付する。
2. 既発注への切替理由、確度を上げた/下げた根拠、廃止候補、未検証点を明記する。
3. 自動push/マージは禁止。人の承認後にマージする。
