# ランブック: 入札データ更新

## 1. 目的・周期・対象
- **目的**: 埼玉県電子入札システムおよび自治体公式入札結果PDFから直近の落札結果差分を取り込み、既発注案件の取りこぼし・新規提案への誤混入を防ぐ。
- **周期**: 隔週（14日ごと、`config/sources.json` `cadenceDays: 14`）
- **対象ファイル**: `data/bids/index.json`, `data/bids/<cityId>.json`, `data/manifest.json`, `state/collection-ledger.json`, `state/proposal-review-queue.json`, `state/proposal-review-summary.json`, `state/validation-baseline.json`（意図的減少時のみ）

## 2. 所要時間目安（実測前の概算）
| フェーズ | 目安 | 備考 |
|---|---:|---|
| 差分検索・公式照合（実ブラウザ） | 30〜60分 | 県電子入札は非ブラウザ503のため実ブラウザ確認 |
| `patch_bids.py` による `data/bids/*`・`manifest.json` 反映 | 15〜20分 | `directLinkStatus`・`exceptions[]`・`deletedRecords[]` 更新含む |
| 検証・差分レポート・既発注影響確認 | 10〜15分 | 新規既発注を仮説見直しキューへ |
| PR作成・レビュー | 10分 | |
| **合計** | **約65〜105分** | 今後実測で校正 |

## 3. 不変条件
- 公開情報のみ。管理番号・件名・開札日・落札者・金額（記載値のまま、税区分/単位を混在合算しない）を公式で確認する。
- 一意キーは `recordKey`（`区分|市|管理番号`）を正本とし、`controlNo` は `(cityId, category, controlNo)` スコープで保持して表示・ポータル検索に用いる。
- `ebidjk2.ebid2.pref.saitama.lg.jp` が自動取得で503となる場合、推測URLを作らず `directLinkStatus: "portal_only"` と `directLinkReason` を記録して管理番号コピー導線を維持する。公式PDF直リンクを取得できた場合は `officialUrl` へ昇格し `directLinkStatus` を更新する（ポータルURLは `sources[]` に保持）。
- 契約締結・履行が未確認の場合は `contractStatus: "UNKNOWN"` を維持する。公式入札経過調書等で契約番号と契約金額の記載が確認できた案件は `contractStatus: "CONTRACT_AMOUNT_RECORDED"` とし、履行完了と誤認させない。
- 金額形態を `amountBasis`（`total` / `monthly` / `unit` / `unknown`）で明示し、月額・単価契約・長期継続賃貸借（総額未確認）を総額と混在させない。税区分（`taxType`: `tax_excluded` / `tax_included` / `unknown`）や予定価格（`estimatedPrice`）が確認できた場合は構造化フィールドへ記録する。
- `controlNo` には必ず埼玉県電子入札システムの管理番号（または市独自番号）を格納し、案件番号が別にある場合は `projectNo` フィールドへ分離する。`winnerCorpNo` 未確認時は空文字ではなく `null` とする。
- 応札参加者一覧のうち他応札者が非ブラウザ取得不能で落札者のみ確認済のレコードは `participantsIncomplete: true` を付与し、非落札者を推測で補完しない。
- `verificationNote` / `directLinkReason` / `exceptions[]` には公開確認事実のみを簡潔に記述し、旧誤記IDやアクションコード（`KK401/402`, `KB401/402`）を残さない。
- 原票未照合案件は `verificationStatus: "UNVERIFIED"` として照合済み（`VERIFIED` / `VERIFIED_CORRECTED`）と区別し、実在未確認案件は勝手に削除せず `NOT_FOUND_DELETE_RECOMMENDED` / `SIMILAR_ONLY_HOLD` で保持して人の判断待ちにする。
- 仮説の `evidenceRefs.bids` には `recordKey` を用い、`UNVERIFIED` や実在未確認フラグ付き入札を紐付けない。
- `exceptions[]` は現行制約（`status: "UNKNOWN"`, `channel: "ebid"|"city_hp"`, `checkedAt`, `periodStart`, `periodEnd` 必須）のみを記録し、承認済み削除履歴は `deletedRecords[]` へ分離する。

## 4. 手順
1. **前回更新日の確認**: `data/bids/index.json` の `updatedAt` / `reconciledAt` と `data/manifest.json` の `layers.bids` を確認し、確認対象期間（前回開札日以降〜当日）を決める。
2. **公式検索（実ブラウザ）**: 埼玉県電子入札（①系統 `ebid`）および自治体独自入札結果ページ（②系統 `city_hp`: 春日部・狭山・入間・鶴ヶ島・川島等のPDF）で対象9自治体の新規落札結果を確認する。
   - 検索キーワードは商材キーワード台帳 `config/product-keywords.json` を参照する（詳細は「8. 商材キーワード台帳の活用手順」）。
   - 重複判定・①②系統クロスチャネル名寄せ・`VERIFIED` 降格ガードは `scripts/patch_bids.py` が実施する。
3. **直リンク判定**: 自治体公式PDFや固有案件URLが到達確認できた場合は `officialUrl` に設定し `directLinkStatus` を更新する。ポータルトップ止まりの場合は理由を明記する。
4. **取得例外の記録**: 物品区分等で調達機関選択肢が無い・取得不可のケースは `exceptions[]` に `channel`・`checkedAt`・`periodStart`・`periodEnd`・`reason` を残す（同区分に新規取得が入ると `patch_bids.py` が該当例外を自動解消する）。
5. **`patch_bids.py` による `data/bids/*`・`manifest.json` 更新**: パッチJSONを作成し、`--dry-run` 確認のうえ `scripts/patch_bids.py` で原子的マージ＋`data/manifest.json` 同期を行い、`python3 scripts/build_ledger.py` で収集台帳を同期する。
   ```bash
   python3 scripts/patch_bids.py --input patch.json --updated-at YYYY-MM-DD --dry-run
   python3 scripts/patch_bids.py --input patch.json --updated-at YYYY-MM-DD
   python3 scripts/build_ledger.py
   ```
6. **仮説影響キュー抽出**: 次を実行して直接影響・新規落札候補・既発注化要注意（`orderedRisk`）を抽出し、`state/proposal-review-queue.json`（および配信用軽量サマリー `state/proposal-review-summary.json`）へ冪等に起票する。**このPRでは `proposals.json` を自動変更せず**、抽出結果と `orderedRisk` 候補をPR本文に列挙する。
   ```bash
   python3 scripts/analyze_impact.py --base HEAD --target WORKTREE --write-queue
   ```

## 5. Antigravity依頼文例
- 推奨モデル: 大量照合は `gemini-helium-high`、検証・コード変更を含む場合は `gemini-pro-orchestrator-neon`

```text
【目的】対象9自治体の直近入札結果差分を scripts/patch_bids.py で data/bids/（index.json + 自治体別詳細JSON）に反映し、新規既発注を報告する。
【対象期間】<YYYY-MM-DD> 〜 <YYYY-MM-DD>
【完了条件】
- 管理番号・件名・開札日・落札者・金額（単位/税区分そのまま）を公式照合し、recordKey 一意・VERIFIED 降格禁止を遵守
- 推測URL禁止。直リンク不可は portal_only と理由を記録、公式PDF取得時は officialUrl 昇格＋sources[] 保持
- 原票未照合は UNVERIFIED で区別、実在未確認案件は削除せずフラグ付きで人の判断待ちとして保持
- data/manifest.json と state/collection-ledger.json を同期
- proposals.json は自動変更せず、既発注化の候補リストを報告JSONに含める
- validate_data.py / build_ledger.py --check / sync_manifest.py --check / check_pwa_cache.py / unittest / test_ui_critical_fixes.mjs / diff_report.py がPASS
- push/PR/マージ禁止。最終報告はJSONのみ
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
python3 scripts/export_brief_md.py --check
# 必要に応じて再生成: python3 scripts/export_brief_md.py -o /path/to/copilot_brief_all.md
```
> 注意: `validate_data.py` は各仮説が実際に参照する個別原典（`evidenceRefs` 等）の日付や未処理の見直しキューに基づき鮮度ズレを検査する（ファイル全体 `bids.updatedAt` による無関係仮説への一律WARNは行わない）。
- **意図的な件数減少がある場合**（例: 実在未確認案件を人の承認で削除）:
  ```bash
  python3 scripts/validate_data.py --update-baseline --reason "例: 人の承認に基づき削除推奨1件を削除（#PR番号）"
  ```

## 7. PR手順
1. PRテンプレートを記入し、`diff_report.py` のMarkdown出力を貼付する。
2. 追加案件・直リンク化件数・未検証（503等）・削除候補・**仮説見直しキュー（新規既発注候補）**を明記する。
3. 自動push/マージは禁止。人の承認後にマージする。

## 8. 商材キーワード台帳（config/product-keywords.json）の活用手順

### 8.1 県電子入札・自治体公式での検索キーワードとしての使い方
- 巡回前に `config/product-keywords.json`（パスコDB業務一覧由来・使用許諾取得済み）から `priority: "対象外"` を除外し、`priority: "重点"` を優先して `keywords[]` を抽出する。
- 埼玉県電子入札システム（「設計・調査・測量」「物品」）および自治体公式入札結果PDFの件名検索・PDF内検索に各キーワードを使用する。
- 全角／半角・大文字／小文字の表記ゆれ（例: `ＧＩＳ` と `GIS`、`３Ｄ` と `3D`、`８年度` と `8年度`）はNFKC正規化相当で吸収して照合する（`validate_data.match_product_keywords()` を補助利用可能）。
- 巡回時間に制約がある場合は、`categories[]`（大分類）、`priority`（重点／通常／対象外）、`officialListed`（公式掲載の主力商材か、受託実績領域か）の順に優先順位を付けて検索する。

### 8.2 ヒット案件の分類付け
- ヒットした台帳項目の `id`・`name`・`categories[]` を用いて案件を分野タグ付けする。複数項目にヒットした場合は、件名の主業務に該当する項目を主分類、付随業務を副分類として扱う。
- `data/bids/` の既存スキーマは変更せず、分類結果は巡回メモ・PR本文の報告および `scripts/analyze_impact.py` による既発注リスク（`orderedRisk`）判定の補助情報として活用する。
- パスコ自身または競合（航測・建設コンサル・GISベンダ等）が落札したヒット案件を把握し、既発注フォローや次回更改タイミングの仮説見直しへ繋げる。

### 8.3 台帳にない新規分野の扱い
- 巡回時または既存入札との照合で、パスコ・競合が応札／落札しているにもかかわらず台帳でヒットしない案件を「台帳の穴（未登録候補）」として記録する（例: 路面下空洞調査、下水道管路背面空洞調査、マンホール蓋設置更新年・型式調査、汚水管渠TVカメラ調査、地籍調査単独、用地測量、下水道総合地震対策実施計画、定期調査報告概要書データ化など）。
- 既存項目の表記ゆれや同義語で吸収できる場合は該当項目の `keywords[]` への追記を提案する。独立した業務領域である場合は、`config/product-keywords.json` への新規項目追加（初期 `priority: "通常"`、`source` に出典・許諾・確認日を明記）をPRで提案する。
- 汎用IT・一般物品（AED、ウイルス対策ソフト、被服、電話設備、印刷物、校務PC等）は商材対象外として台帳に追加しない。また、`測量`・`調査`・`設計`・`GIS` などの汎用すぎる単一語は `scripts/validate_data.py` の禁止語ルールにより登録不可とする。
