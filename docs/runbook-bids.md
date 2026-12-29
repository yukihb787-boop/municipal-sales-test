# ランブック: 入札データ更新

## 1. 目的・周期・対象
- **目的**: 埼玉県電子入札システムおよび自治体公式入札結果PDFから直近の落札結果差分を取り込み、既発注案件の取りこぼし・新規提案への誤混入を防ぐ。
- **周期**: 隔週（14日ごと、`config/sources.json` `cadenceDays: 14`）
- **対象ファイル**: `data/bids.json`, `data/manifest.json`, `state/validation-baseline.json`（意図的減少時のみ）

## 2. 所要時間目安（実測前の概算）
| フェーズ | 目安 | 備考 |
|---|---:|---|
| 差分検索・公式照合（実ブラウザ） | 30〜60分 | 県電子入札は非ブラウザ503のため実ブラウザ確認 |
| `bids.json` / `manifest.json` 反映 | 15〜20分 | `directLinkStatus`・`exceptions[]` 更新含む |
| 検証・差分レポート・既発注影響確認 | 10〜15分 | 新規既発注を仮説見直しキューへ |
| PR作成・レビュー | 10分 | |
| **合計** | **約65〜105分** | 今後実測で校正 |

## 3. 不変条件
- 公開情報のみ。管理番号・件名・開札日・落札者・金額（記載値のまま、税区分/単位を混在合算しない）を公式で確認する。
- `ebidjk2.ebid2.pref.saitama.lg.jp` が自動取得で503となる場合、推測URLを作らず `directLinkStatus: "portal_only"` と `directLinkReason` を記録して管理番号コピー導線を維持する。
- 契約締結・履行が未確認の場合は `contractStatus: "UNKNOWN"` を維持する。公式入札経過調書等で契約番号と契約金額の記載が確認できた案件は `contractStatus: "CONTRACT_AMOUNT_RECORDED"` とし、履行完了と誤認させない。
- 金額形態を `amountBasis`（`total` / `monthly` / `unit` / `unknown`）で明示し、月額・単価契約・長期継続賃貸借（総額未確認）を総額と混在させない。
- `controlNo` には必ず埼玉県電子入札システムの管理番号（または市独自番号）を格納し、案件番号が別にある場合は `projectNo` フィールドへ分離する。
- 応札参加者一覧のうち他応札者が非ブラウザ取得不能で落札者のみ確認済のレコードは `participantsIncomplete: true` を付与し、非落札者を推測で補完しない。
- `verificationNote` / `directLinkReason` / `exceptions[]` には公開確認事実のみを簡潔に記述し、旧誤記IDやアクションコード（`KK401/402`, `KB401/402`）を残さない。
- 実在未確認案件は勝手に削除せず `verificationStatus`（`NOT_FOUND_DELETE_RECOMMENDED` / `SIMILAR_ONLY_HOLD`）等で保持し、人の判断待ちにする。
- 仮説の `evidenceRefs.bids` にフラグ付き入札を紐付けない。

## 4. 手順
1. **前回更新日の確認**: `data/bids.json` の `updatedAt` と `data/manifest.json` の `layers.bids` を確認し、確認対象期間（前回開札日以降〜当日）を決める。
2. **公式検索（実ブラウザ）**: 埼玉県電子入札および自治体独自入札結果ページ（春日部・狭山・入間・川島等のPDF）で対象9自治体の新規落札結果を確認する。
   - 重複判定は `recordKey`（`区分|市|管理番号`）および `controlNo` で行う。
3. **直リンク判定**: 自治体公式PDFや固有案件URLが到達確認できた場合は `officialUrl` に設定し `directLinkStatus` を更新する。ポータルトップ止まりの場合は理由を明記する。
4. **取得例外の記録**: 物品区分等で調達機関選択肢が無い・取得不可のケースは `exceptions[]` に理由と確認日を残す。
5. **`bids.json`・`manifest.json` 更新**: 新規件数を反映し、両ファイルの `updatedAt`（および `manifest.json` の `generatedAt`、`layers.bids.count`）を同期する。
6. **仮説影響キュー抽出**: 次を実行して直接影響・新規落札候補・既発注化要注意（`orderedRisk`）を抽出し、`state/proposal-review-queue.json` へ冪等に起票する。**このPRでは `proposals.json` を自動変更せず**、抽出結果と `orderedRisk` 候補をPR本文に列挙する。
   ```bash
   python3 scripts/analyze_impact.py --base HEAD --target WORKTREE --write-queue
   ```

## 5. Antigravity依頼文例
- 推奨モデル: 大量照合は `gemini-helium-high`、検証・コード変更を含む場合は `gemini-pro-orchestrator-neon`

```text
【目的】対象9自治体の直近入札結果差分を data/bids.json に反映し、新規既発注を報告する。
【対象期間】<YYYY-MM-DD> 〜 <YYYY-MM-DD>
【完了条件】
- 管理番号・件名・開札日・落札者・金額（単位/税区分そのまま）を公式照合
- 推測URL禁止。直リンク不可は portal_only と理由を記録
- 実在未確認案件は削除せずフラグ付きで人の判断待ちとして保持
- data/manifest.json の bids 件数・updatedAt を同期
- proposals.json は自動変更せず、既発注化の候補リストを報告JSONに含める
- validate_data.py / unittest / test_ui_critical_fixes.mjs / diff_report.py がPASS
- push/PR/マージ禁止。最終報告はJSONのみ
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
# 必要に応じて再生成: python3 scripts/export_brief_md.py -o /path/to/copilot_brief_all.md
```
> 注意: `bids.updatedAt` が `proposals.updatedAt` より新しくなると `validate_data.py` が非致命 `WARN` を出す。これは仮説の見直し要否を知らせる正常な警告である。
- **意図的な件数減少がある場合**（例: 実在未確認案件を人の承認で削除）:
  ```bash
  python3 scripts/validate_data.py --update-baseline --reason "例: 人の承認に基づき削除推奨1件を削除（#PR番号）"
  ```

## 7. PR手順
1. PRテンプレートを記入し、`diff_report.py` のMarkdown出力を貼付する。
2. 追加案件・直リンク化件数・未検証（503等）・削除候補・**仮説見直しキュー（新規既発注候補）**を明記する。
3. 自動push/マージは禁止。人の承認後にマージする。
