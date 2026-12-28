# 自治体営業参謀 v3

埼玉県内9自治体の公開情報（総合計画・DX計画・施政方針・予算・入札・営業仮説・議会記録）を統合した、ビルド不要の静的Webアプリです。外部CDN・外部フォント・外部APIは使用しません。

## ファイル構成

```text
.
├── index.html             # 画面骨格（ハッシュルーティング5タブ＋自治体詳細＋モーダル）
├── assets/
│   ├── app.css            # モバイル（340px〜）およびPC対応スタイル
│   └── app.js             # データ読込・検索・詳細遅延取得・訪問メモ・自己診断
├── data/                  # 公開データ層（読み取り専用）
│   ├── manifest.json      # 各レイヤーの更新日・件数・集計
│   ├── plans.json         # 総合計画・DX計画・施政方針
│   ├── budgets.json       # 予算
│   ├── bids.json          # 入札（落札結果・取得例外）
│   ├── proposals.json     # 営業仮説（新規候補と既発注・フォローを分離）
│   └── council/
│       ├── index.json     # 議会一覧（初期読込対象）
│       └── <cityId>.json  # 自治体別の議会詳細（モーダル表示時に遅延取得）
├── config/sources.json    # 公式情報源と巡回周期の台帳
├── state/collection-ledger.json  # 自治体×会期の収集状態台帳
├── docs/update-pipeline.md       # 定期更新・取得漏れ防止の設計
├── manifest.webmanifest / sw.js  # PWA（オフラインでも最後のデータを表示）
└── scripts/
    ├── build_council_data.py  # 内部議会データ→公開用データ変換（許可リスト方式）
    ├── build_ledger.py        # 収集台帳の生成
    ├── check_freshness.py     # レイヤー鮮度（巡回周期超過）チェック
    └── validate_data.py       # manifestと実データの整合検証
```

## ローカル起動方法

ブラウザのセキュリティ制約により `file://` で直接開くと `fetch` が失敗するため、リポジトリ直下でローカルHTTPサーバーを起動して開いてください。

```bash
python3 -m http.server 8000
```

起動後、ブラウザで `http://localhost:8000/` を開きます。

## データ更新・検証手順

1. 公開情報に基づき `data/` 配下のJSON（または議会生成スクリプト `scripts/build_council_data.py`）を更新し、`data/manifest.json` の件数・更新日を同期します。
2. 定期更新の考え方・取得漏れ防止の仕組みは `docs/update-pipeline.md` を参照してください。更新はPR経由で、検証を通らないデータは公開しません。
3. 以下の検証スクリプトで件数一致・status値・出典URL有無・スキーマをチェックします。

```bash
python3 scripts/validate_data.py
```

4. ブラウザでアプリの「メンテナンス」タブ（`#maintenance`）を開き、「自己診断を実行」または「全自治体の議会詳細を取得して診断」で画面側の照合結果を確認します。

## 運用上の注意

- 公開情報のみを扱ってください。訪問メモには社内機密・個人情報を入力しないでください。
- 訪問メモは端末の `localStorage`（`msl_v254_user_notes`）に保存されます。バックアップJSONをGitHub等の公開場所へアップロードしないでください。
- 議会 `status` の定義: `confirmed`＝答弁本文を確認済み、`provisional`＝質問内容まで確認（答弁未確認）、`unknown`＝質問タイトルまで。質問が取り下げ等（`closed === "withdrawn"`）の項目は表示側で未確認カウントから分離し「答弁なし（取り下げ等）」として集計します（`data/manifest.json` との集計差異はメンテナンス画面に説明を表示）。
- 議会検索はデフォルトで答弁確認済み優先（新着順へ切替可）、自治体詳細は答弁確認済みの最新5件を表示し答弁待ち会期は折りたたみ分離しています。入札一覧は開札日（`openDate`）降順（日付不明は末尾）で表示します。
- 入札の検索結果0件は「発注なし」の証明ではなく、契約状況 `UNKNOWN` は落札確認のみ（契約締結・履行は未確認）を意味します。
