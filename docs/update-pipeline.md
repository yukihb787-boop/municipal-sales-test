# 定期更新パイプライン設計（取得漏れ防止）

方針: 速さより、取りこぼしに気づけること。取得できなかったものは
「無い」ことにならず、台帳に未完了として残り続ける。

## 役割分担

| 担当 | 役割 |
|---|---|
| Muse | 定期巡回の起動、公式サイトの実ブラウザ確認、要件判断、差分レビュー、PR作成、異常の通知 |
| Antigravity | 抽出・分類・変換の実装、検証スクリプト、画面実装。報告はJSONで機械採点できる形 |
| Git / GitHub | 正本と履歴。更新はすべてPR。CIが件数・スキーマ・漏れ指標を検証。マージは人の承認 |
| GitHub Actions | 決定的な検証のみ（データ検証、鮮度チェック）。取得そのものは行わない（会議録システムはJS必須で、認証情報も置かない） |

## レイヤーと巡回周期

| レイヤー | 周期 | きっかけ |
|---|---|---|
| council（議会） | 定例会ごとに本収集＋週1回の未確認再確認 | 質問通告一覧の公表で質問を登録し、会議録公表で答弁を確定させる二段階 |
| bids（入札） | 約2週間ごと | 埼玉県電子入札の差分。既知ID台帳で重複を弾く |
| budgets（予算） | 年4回＋補正予算時 | 当初・補正の公表 |
| plans（計画・施政方針） | 年1回＋改訂検知時 | 施政方針は例年2月ごろ |
| proposals（営業仮説） | 月1回、人の判断で更新 | データ更新だけで自動変更しない。影響判定キューに入れて人が判断 |

## 取得漏れを防ぐ仕組み

1. **台帳が先**（`state/collection-ledger.json`）
   `config/sessions.json`（または `--add-session YYYY-MM`）により新会期を先行登録し、自治体×会期×レイヤーの全セルを先に作る。セルは必ず次のどれか:
   `complete` / `complete_unverified_population`（全採用確認済だが母集団未照合） / `partial` / `pending_publication` / `fetch_error` /
   `not_attempted` / `confirmed_zero`。空欄は存在しない。
   「0件だった」と「まだ見ていない」を絶対に混同しない。また `fetchError` が残るセル・母集団未確認セルは `complete` にできない。
2. **母集団との照合**
   公式の質問一覧の総数（母集団）と、関連性フィルタで採用した件数を分けて記録する。
   説明できない差があるセルは `complete` にできない。
3. **二経路確認（議会）**
   質問通告一覧（何が聞かれたか）と会議録本文（何と答えたか）は別経路で確認する。
   答弁本文を読めたものだけ `confirmed`。質問内容までが `provisional`、題名だけが `unknown`。
   取り下げ・取り消しは「答弁なし」として閉じ、未確認の追跡対象から外す。
4. **未確認は期限付きで残る**
   `provisional` / `unknown` は次回確認日を持ち、確定するか取り下げが分かるまで週次で再確認する。
   会議録未公表は `pending_publication` として、収集失敗と分ける。
5. **冪等と既知ID**
   安定IDと内容ハッシュで差分を取る。同じ入力を再実行したら差分ゼロ。
   削除は自動で行わず、消えた候補は差分レポートで人が判断する。
6. **失敗しても現行を壊さない**
   取得・変換はステージングで行い、検証を通ったものだけPRにする。
   壊れたJSON・件数減少・confirmed減少・出典欠落はCIで止める。
   取得失敗時は直前の正常データを保持し、セルを `fetch_error` にして再試行キューへ。
7. **再試行とエスカレーション**
   一時的な失敗（メンテナンス期間含む）は間隔を空けて再試行する。
   上限を超えたら自動で諦めず、Museから人へ「どの自治体の何が取れていないか」を通知する。
8. **鮮度の可視化**
   `scripts/check_freshness.py` がレイヤーごとの最終更新と周期から期限切れを検出する。
   サイトのメンテナンス画面でも台帳の状態と最終確認日を見られるようにする。
9. **出典の保持**
   全項目に公式URL・出典名・取得日時を持つ。検索結果の断片や題名だけで答弁を確定しない。
   代替の公式資料（議会だより、教育委員会資料等）で確認した場合は、その旨を出典に残す。

## 更新の流れ

1. Museが巡回を起動し、台帳から期限が来たセルを取り出す。
2. 公式一覧で母集団を確認し、台帳に総数を記録する。
3. 実ブラウザで会議録本文等を確認する（JS必須の会議録システムはテキスト取得で粘らない）。
4. Antigravityが抽出・分類し、JSON報告（件数内訳、出典、未検証点）を返す。
5. 変換スクリプトが公開用データを生成し、検証スクリプトとCIが件数・重複・出典・漏れ指標を確認する。
6. 差分レポート（追加・変更・再分類・削除候補と理由）を付けたPRを作る。
7. 人がマージして公開。営業仮説への影響は別キューで人が判断する。

## 現在の既知の未完了（2026-12-27時点）

- 2026年12月定例会254件: 答弁未公表・未到達が大半。会議録公表後に確定させる。
- 狭山市2026年9月: 会議録システム未掲載のため8件が未確認。掲載後に再確認。
- 取り下げ・取り消し4件（所沢2・上尾2）: 答弁なしとして確定済み。追跡不要。

## 運用ドキュメント・検証ツール（2026-12-29追加）

- **議会データ正本一本化・delta形式・部分更新**: `data/council/index.json`（13項目）＋ `data/council/<cityId>.json`（delta形式 `schemaVersion: 2`, `format: "delta"`, 10項目）を公開正本とし、共通ローダー `scripts/council_loader.py`（フロントエンドは `assets/app.js` 読込時マージ）で22項目を完全復元する。`scripts/patch_council_session.py` で自治体×会期単位に差分マージする（手修正を消さない）。`scripts/build_council_data.py` は互換・一括変換用。
- **入札データ分割・差分マージ**: `data/bids/index.json`（一覧・取得例外・削除履歴）＋ `data/bids/<cityId>.json`（自治体別詳細）へ分離し、共通ローダー `scripts/bids_loader.py` で復元・`recordKey` 解決を行う。更新は `scripts/patch_bids.py` で差分マージ（①②系統名寄せ・`VERIFIED` 降格防止・例外自動解消・`manifest.json` 連動同期）を実施する。
- **原子的書き込み・ステージング**: `scripts/atomic_io.py`（`atomic_write_text` / `atomic_write_json` / `FileLock` / `StagingBatch`）により、全更新スクリプトがステージング検証→一時ファイル→`fsync`→`chmod`（新規 `0o644`／既存モード継承）→`os.replace` で反映する。
- **スナップショット読込共通基盤**: `scripts/snapshot_io.py` がディレクトリ／git参照からのスナップショット読込および正規化ハッシュ算出を共通化し、`analyze_impact.py` / `diff_report.py` / `sync_source_snapshots.py` から利用する。
- **manifest統一同期 & PWAキャッシュ世代整合**: `scripts/sync_manifest.py` が全5レイヤーから `data/manifest.json`（`generatedAt = max()`、`offlineCache` 実測バイト数）を決定論的に同期し、`scripts/check_pwa_cache.py` が `sw.js` `VERSION`・`manifest.version`・データ世代・シェル変更時の `VERSION` 更新漏れを検査する。
- **台帳検証（読み取り専用）**: `python3 scripts/build_ledger.py --check` により、ファイルを書き換えずに `state/collection-ledger.json` の最新性を検証できる。
- **ベースライン比較**: `state/validation-baseline.json` に前回検証済み件数（各レイヤー・`confirmed`・市別）を保持し、`scripts/validate_data.py` が減少をエラーとして検出する。意図的な減少は人の承認後に `python3 scripts/validate_data.py --update-baseline --reason "<理由>"` で更新する。
- **差分レポート生成**: `python3 scripts/diff_report.py --base HEAD --target WORKTREE` で更新前後の件数・状態遷移・新規/削除・減少警告をMarkdown出力する（PR本文へ貼付）。
- **影響分析・仮説見直しキュー**: `python3 scripts/analyze_impact.py --base HEAD --target WORKTREE --write-queue` で4原典レイヤー変更から影響仮説・既発注化要注意候補（`orderedRisk`）・本文埋め込み管理番号/金額ドリフトを抽出し、`state/proposal-review-queue.json`（およびフロント配信用軽量サマリー `state/proposal-review-summary.json`）へ冪等に起票する（`proposals.json` は自動変更しない）。
- **仮説ソーススナップショット同期**: `scripts/sync_source_snapshots.py`（`--check` / `--write`）が `state/proposal-source-snapshots.json` を管理し、`validate_data.py` および `analyze_impact.py` での原典サイレント編集検知に利用する（仮説更新後に `--write` で同期、`--check` でドリフト0を検査）。
- **計画PDFページ手動検証**: `scripts/verify_plan_pages.py`（`--pdf-dir` / `--pdf-map` / `--fetch --strict`）は、計画・予算更新時に固定 `pdfPage` / `quote` のズレをローカルまたは取得PDFで検査する手動CLI（外部PDF取得を伴うためCI対象外）。
- **社内Copilot掛け合わせ用MD出力**: `node scripts/export_brief_md.mjs --check`（`--city <cityId>` / `--region <エリア>` / `--digest` / `-o <出力パス>` 指定可、正本は `assets/app-export.js`）で、公開情報のみ（訪問メモ・`internalNote` 除外）のブリーフMarkdownを生成・検査する。Webアプリの点検タブ（`#maintenance`）・営業仮説一覧（`#proposals`）からも同様にBlobダウンロード／クリップボードコピーが可能。
- **議会内部スキーマ・ID規則**: [council-data-schema.md](council-data-schema.md)（`undated` ID 20件一覧・再現手順を含む）
- **運用ランブック（4本）**:
  - [runbook-council.md](runbook-council.md)（議会更新）
  - [runbook-bids.md](runbook-bids.md)（入札更新）
  - [runbook-budgets-plans.md](runbook-budgets-plans.md)（予算・計画・施政方針更新）
  - [runbook-proposals.md](runbook-proposals.md)（営業仮説見直し）
