# パブリック・アイ（自治体営業参謀 v3）

埼玉県内9自治体の公開情報（総合計画・DX計画・施政方針・予算・入札・営業仮説・議会記録）を統合した、ビルド不要の静的Webアプリです。外部CDN・外部フォント・外部APIは使用しません。

## ファイル構成

```text
.
├── index.html             # 画面骨格（ハッシュルーティング5タブ＋自治体詳細＋更新アクティビティ＋落札企業一覧＋モーダル）
├── assets/
│   ├── app.css            # モバイル（340px〜）およびPC対応スタイル
│   ├── app-meta.js        # config/app-meta.json から自動生成する共通定数・URL分類ロジック
│   ├── app-shared.js      # ブラウザ・Node CLI共有の純粋関数（URL分類・整形・入札詳細展開）
│   ├── app-data.js        # 定数・SafeStorage・state・ユーティリティ・データ取得・鮮度集計
│   ├── app-notes.js       # 訪問メモ・設定・保守点検・メモ入出力・Copilot用MD出力UI連携
│   ├── app-export.js      # Copilot用ブリーフMD生成（遅延読込・Node CLI単一正本）
│   ├── app.js             # ハッシュルーティング・主要ビュー描画・モーダル基盤・イベント配線・初期化
│   └── icon.svg           # アプリアイコン（SVGベクター）
├── data/                  # 公開データ層（読み取り専用）
│   ├── manifest.json      # 各レイヤーの更新日・件数・集計・オフライン保存サイズ
│   ├── plans.json         # 総合計画・DX計画・施政方針
│   ├── budgets.json       # 予算（現行年度＋archives[]）
│   ├── bids/
│   │   ├── index.json     # 入札一覧・取得例外・削除履歴（初期読込対象）
│   │   └── <cityId>.json  # 自治体別の入札詳細（参加者・照合メモ・出典、遅延取得）
│   ├── proposals.json     # 営業仮説（新規候補と既発注・フォローを分離）
│   └── council/
│       ├── index.json     # 議会一覧（初期読込対象）
│       └── <cityId>.json  # 自治体別の議会詳細（delta形式、モーダル表示時に遅延取得）
├── config/
│   ├── app-meta.json      # 共通定数・URL具体性分類ルールの正本
│   ├── known-gaps.json    # 議会の既知ギャップ定義
│   ├── product-keywords.json  # 商材キーワード台帳（公式URL・確認日付き、画面側で入札実績逆引き）
│   ├── sessions.json      # 予定会期マスタ（build_ledger先行生成用）
│   └── sources.json       # 公式情報源・巡回周期・停止窓の台帳
├── state/
│   ├── collection-ledger.json       # 自治体×会期の収集・試行記録台帳（schemaVersion 2）
│   ├── proposal-review-queue.json   # 影響分析で起票された営業仮説見直しキュー（バックエンド詳細）
│   ├── proposal-review-summary.json # 見直しキューのフロント配信用軽量サマリー
│   ├── proposal-source-snapshots.json  # 営業仮説根拠ソースの鮮度検知スナップショット
│   └── validation-baseline.json     # 検証ベースライン（件数・confirmed減少検知）
├── docs/
│   ├── update-pipeline.md        # 定期更新・取得漏れ防止の設計
│   ├── council-data-schema.md    # 議会内部データ形式・ID規則（undated 20件含む）・再現手順
│   ├── runbook-council.md        # ランブック: 議会更新
│   ├── runbook-bids.md           # ランブック: 入札更新
│   ├── runbook-budgets-plans.md  # ランブック: 予算・計画・施政方針更新
│   └── runbook-proposals.md      # ランブック: 営業仮説見直し
├── .github/
│   ├── pull_request_template.md  # PRテンプレート
│   └── workflows/validate.yml    # GitHub Actions 定期・PR検証ワークフロー
├── tests/
│   ├── test_data_pipeline.py     # データ検証・パイプライン・CLI Python単体テスト
│   └── test_ui_critical_fixes.mjs # UI/SW/MD出力シミュレーション検証（Node）
├── manifest.webmanifest / sw.js  # PWA（オフラインでも最後のデータを表示）
└── scripts/
    ├── app_meta.py            # config/app-meta.json 読込・URL具体性分類共通モジュール
    ├── atomic_io.py           # 原子的書き込み（0644/既存モード継承）・排他ロック・ステージング基盤
    ├── analyze_impact.py      # 原典変更の影響分析・見直しキュー起票
    ├── bids_loader.py         # 入札index＋自治体別詳細の共通マージローダー・recordKey解決
    ├── build_app_meta.py      # assets/app-meta.js の決定論的生成・同期検査
    ├── build_council_data.py  # 外部一括議会JSON→公開変換（互換・ラウンドトリップ用）
    ├── build_ledger.py        # 収集台帳の生成・試行記録更新・--check検証（排他ロック・冪等）
    ├── check_freshness.py     # レイヤー鮮度（巡回周期超過）チェック
    ├── check_pwa_cache.py     # sw.js VERSIONとデータ世代の整合チェック
    ├── council_loader.py      # 議会index＋delta詳細の共通マージローダー
    ├── diff_report.py         # 更新前後の件数・状態遷移・新規/削除Markdownレポート
    ├── export_brief_md.mjs    # 社内Copilot掛け合わせ用ブリーフMD出力・検査CLI（assets/app-export.js 単一正本・公開情報のみ）
    ├── patch_bids.py          # 入札公開正本の差分マージ・①②系統名寄せ・例外更新CLI
    ├── patch_council_session.py  # 議会公開正本の自治体×会期部分差分マージCLI
    ├── snapshot_io.py         # ディレクトリ／git参照スナップショット読込・正規化ハッシュ共通基盤
    ├── sync_manifest.py       # data/manifest.json の決定論的統一同期（offlineCache含む）
    ├── sync_source_snapshots.py  # state/proposal-source-snapshots.json の同期・ドリフト検査
    ├── validate_data.py       # manifest・新スキーマ・ベースライン減少検知・作業ツリー衛生検証
    └── verify_plan_pages.py   # 計画・予算PDFページ番号/引用の手動検証CLI（CI対象外）
```

## ローカル起動方法

ブラウザのセキュリティ制約により `file://` で直接開くと `fetch` が失敗するため、リポジトリ直下でローカルHTTPサーバーを起動して開いてください。

```bash
python3 -m http.server 8000
```

起動後、ブラウザで `http://localhost:8000/` を開きます。

## データ更新・検証手順

1. 公開情報に基づき `data/` 配下のJSON（議会は `scripts/patch_council_session.py` で自治体×会期単位に部分更新、入札は `scripts/patch_bids.py` で差分マージ）を更新し、`python3 scripts/sync_manifest.py` で `data/manifest.json` の件数・更新日・オフライン保存サイズを統一同期します。
2. 定期更新の考え方・取得漏れ防止の仕組みは `docs/update-pipeline.md` を参照してください。更新はPR経由で、検証を通らないデータは公開しません。
3. 以下の検証スクリプトで件数一致・status値・全レイヤー出典URL形式（計画の公式URL/PDF URL含む）・営業仮説 `evidenceRefs`（入札は `recordKey`）および `planSources`（計画PDFページ参照）の整合性・個別原典鮮度警告をチェックします。

```bash
node --check assets/app-meta.js && node --check assets/app-shared.js && node --check assets/app-data.js && node --check assets/app-notes.js && node --check assets/app-export.js && node --check assets/app.js && node --check sw.js && node --check scripts/export_brief_md.mjs && node --check tests/test_ui_critical_fixes.mjs
python3 scripts/build_app_meta.py --check
python3 scripts/validate_data.py
python3 scripts/build_ledger.py --check
python3 scripts/sync_manifest.py --check
python3 scripts/sync_source_snapshots.py --check
python3 scripts/check_pwa_cache.py --base HEAD --target WORKTREE
python3 -m unittest discover -s tests -v
node tests/test_ui_critical_fixes.mjs
python3 scripts/check_freshness.py
python3 scripts/diff_report.py --base HEAD --target WORKTREE
node scripts/export_brief_md.mjs --check
```

- **運用位置付けの補足**:
  - `scripts/sync_source_snapshots.py`: 営業仮説の根拠ソース鮮度検知スナップショット（`state/proposal-source-snapshots.json`）を管理します。人の判断で `data/proposals.json` を更新した後に `--write` で同期し、`--check` でドリフト0を確認します。
  - `scripts/verify_plan_pages.py`: 計画・予算PDFの更新時に、固定された `pdfPage` / `quote`（予算明細は事業名＋金額のフォールバック照合）のページズレを手動検証するCLIです（`--pdf-dir` / `--pdf-map` / `--include-budgets` / `--fetch --strict`）。外部PDF取得を伴うためGitHub Actions CIでは実行しません。

### 社内Copilot掛け合わせ用MD出力

- **アプリ内**: 「点検」（`#maintenance`）上部の **Copilot用MD出力**、または「営業仮説」（`#proposals`）上部の導線から、全自治体／自治体別を選んで `.md` ダウンロード（Blob）またはクリップボードコピーができます（端末内の訪問メモは除外）。
- **CLI**: 定期更新時などに同じ構成のMDを再生成・検査できます。

```bash
node scripts/export_brief_md.mjs --check
node scripts/export_brief_md.mjs -o copilot_brief_all.md
node scripts/export_brief_md.mjs --city ageo -o copilot_brief_ageo.md
```

> 意図的な件数減少がある場合は、人の承認後に `python3 scripts/validate_data.py --update-baseline --reason "<理由>"` で `state/validation-baseline.json` を更新します。各層の更新手順は `docs/runbook-*.md` を参照してください。

4. ブラウザでアプリの「メンテナンス」タブ（`#maintenance`）を開き、原典URL具体性集計および「自己診断を実行」／「全自治体の議会詳細を取得して診断」で画面側の照合結果を確認します。

## 運用上の注意

- 公開情報のみを扱ってください。訪問メモには社内機密・個人情報を入力しないでください。
- 訪問メモは端末の `localStorage`（`msl_v254_user_notes`）に保存されます。バックアップJSONをGitHub等の公開場所へアップロードしないでください。
- 議会 `status` の定義: `confirmed`＝答弁本文を確認済み、`provisional`＝質問内容まで確認（答弁未確認）、`unknown`＝質問タイトルまで。質問が取り下げ等（`closed === "withdrawn"`）の項目は表示側で未確認カウントから分離し「答弁なし（取り下げ等）」として集計します（`data/manifest.json` との集計差異はメンテナンス画面に説明を表示）。
- 議会検索はデフォルトで答弁確認済み優先（新着順へ切替可）、自治体詳細は答弁確認済みの最新5件を表示し答弁待ち会期は折りたたみ分離しています。入札一覧は開札日（`openDate`）降順（日付不明は末尾）で表示します。
- ホーム（`#home`）は都道府県（`prefectureCode`順）→地域（`region`）→自治体カードの階層で表示し、年度セレクタ（`#home?fy=2026` 等、4月〜翌3月）で議会・入札件数を絞り込めます（営業仮説は年度対象外として全期間表示）。自治体マスタ（`config/app-meta.json`）は総務省6桁自治体コード・県コードおよび拡張用 `branchCode`（公開リポジトリでは `null`）を保持します。
- 落札企業一覧（`#companies`、入札検索・点検タブから遷移）は `data/bids/index.json` の落札者（`winner`）のみで遅延集約した軽量ビューです。金額合算は行わず、応札者（参加者）は対象外、原票未照合（`UNVERIFIED`）を含む旨を明示します。
- 入札の検索結果0件は「発注なし」の証明ではなく、契約状況 `UNKNOWN` は落札確認のみ（契約締結・履行は未確認）を意味します。
- 営業仮説の根拠は `evidenceRefs`（計画・予算・入札・議会）で相互リンクされており、実在未確認フラグ付き入札は根拠へ紐付けません。出典リンクには具体性バッジ（直リンク／一覧／ポータルトップ）を併記し、電子入札ポータルトップ止まり案件は「管理番号コピー＋ポータルを開く」導線から検索できます。
