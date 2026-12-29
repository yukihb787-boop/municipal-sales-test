# 議会データ公開正本スキーマ・ID生成規則・部分更新手順

正本: `data/council/index.json`（`INDEX_FIELDS` 13項目）＋ `data/council/<cityId>.json`（delta形式 `schemaVersion: 2`, `format: "delta"`, `DETAIL_FIELDS` 10項目）。共通ローダー: `scripts/council_loader.py`（日常更新: `scripts/patch_council_session.py` / 互換・一括変換: `scripts/build_council_data.py`）
件数・状態内訳の最新値は `data/manifest.json` を正とする（この文書に固定件数を直書きしない）。

## 1. 議会データの正本一本化・delta形式と分離方針

- **正本（Single Source of Truth）**: **リポジトリ内の公開ファイル `data/council/index.json` と `data/council/<cityId>.json`（9自治体分・delta形式）のペアを唯一の正本**とする。過去の直接修正（ステータス降格・表記正規化・URL修正等）が外部からの一括上書きで消失しないよう、日常更新は `scripts/patch_council_session.py` で自治体×会期単位に差分マージする。
- **delta形式（`schemaVersion: 2`, `format: "delta"`）**: 2026-12-29 の Tier B 構造削減により、`index.json` と詳細9ファイルの全13項目重複を解消した。各自治体ファイルには `id` と詳細専用項目（`DETAIL_FIELDS` 10項目）のみを保存する。
  - Python側は共通ローダー `scripts/council_loader.py`（`load_merged_council_by_city` / `merge_council_maps` / `merge_council_item`）で `index.json` と結合し、`PUBLIC_FIELDS`（22項目）を完全復元する。旧コミット比較等のためレガシーフル形式（`format: "delta"` なし）も後方互換で読込可能。
  - フロントエンド（`assets/app.js` `loadCityCouncilDetail`）も詳細JSON取得時に `state.data.councilIndex.items` と `id` キーでマージし、完全レコードとして扱う。
- **`scripts/build_council_data.py` の役割**: 外部の一括JSONデータセットからの互換変換・許可リストフィルタ・ラウンドトリップ冪等性検証用ツールとして維持する（出力は delta 形式。日常の部分更新には使わない）。
- **許可リスト制御**: `council_loader.py` / `build_council_data.py` / `patch_council_session.py` は以下の項目だけをコピーして公開JSONを生成する。入力に `inferences` や `contentHash` 等の内部フィールドが含まれていても自動では漏洩しない。
  - `PUBLIC_FIELDS`（22項目、合成後の完全レコード）:
    `id`, `cityId`, `meetingDate`, `session`, `sessionKey`, `category`, `theme`, `questionSummary`, `answerSummary`, `answererRole`, `stance`, `progress`, `progressBucket`, `pascoFields`, `facts`, `unknowns`, `closed`, `officialUrl`, `sources`, `sourceTitle`, `retrievedAt`, `status`
  - `INDEX_FIELDS`（13項目、`data/council/index.json` へ出力。`closed: null` はキー省略）:
    `id`, `cityId`, `meetingDate`, `session`, `sessionKey`, `theme`, `questionSummary`, `answerSummary`, `progress`, `progressBucket`, `pascoFields`, `status`, `closed`
  - `DETAIL_FIELDS`（10項目、`data/council/<cityId>.json` へ delta 出力。`category: "general-question"` は既定値として省略）:
    `id`, `category`, `answererRole`, `stance`, `facts`, `unknowns`, `officialUrl`, `sources`, `sourceTitle`, `retrievedAt`

### 公開 delta JSON 例（`data/council/<cityId>.json`）

```json
{
 "schemaVersion": 2,
 "format": "delta",
 "cityId": "ageo",
 "name": "上尾市",
 "updatedAt": "2026-12-29",
 "counts": { "total": 147, "byStatus": { "...": 0 }, "byCity": { "...": 0 }, "bySessionKey": { "...": 0 } },
 "items": [
  {
   "id": "ageo_20260916_0123456789",
   "answererRole": "部長",
   "stance": "推進",
   "facts": ["確認済み事実"],
   "unknowns": ["次年度予算額"],
   "officialUrl": "https://ssp.kaigiroku.net/tenant/ageo/...",
   "sources": [
    {
     "kind": "minutes",
     "specificity": "direct",
     "url": "https://ssp.kaigiroku.net/tenant/ageo/...",
     "label": "会議録本文"
    }
   ],
   "sourceTitle": "上尾市議会会議録",
   "retrievedAt": "2026-12-27T00:00:00+09:00"
  }
 ]
}
```

## 2. 入力JSONスキーマ

### トップレベル構造

```json
{
  "updatedAt": "2026-12-27",
  "items": [
    {
      "id": "ageo_20260916_0123456789",
      "cityId": "ageo",
      "meetingDate": "2026-09-16",
      "session": "令和8年9月定例会",
      "category": "general-question",
      "theme": "樹木管理について",
      "questionSummary": "街路樹の点検・維持管理方針について質問。",
      "answerSummary": "計画的な点検を進め、更新を検討する旨答弁。",
      "answererRole": "部長",
      "stance": "推進",
      "progress": "検討中",
      "pascoFields": ["環境保全"],
      "facts": ["確認済み事実"],
      "unknowns": ["次年度予算額"],
      "officialUrl": "https://ssp.kaigiroku.net/tenant/ageo/...",
      "sources": [
        {
          "kind": "minutes",
          "specificity": "direct",
          "url": "https://ssp.kaigiroku.net/tenant/ageo/...",
          "label": "会議録本文"
        }
      ],
      "sourceTitle": "上尾市議会会議録",
      "retrievedAt": "2026-12-27T00:00:00+09:00",
      "status": "confirmed",
      "inferences": ["非公開の内部メモ（公開出力では除去される）"],
      "contentHash": "sha256:..."
    }
  ]
}
```

### フィールド一覧

| フィールド | 必須 | 型 | 説明・制約 |
|---|---|---|---|
| `id` | 必須 | string | 全件一意。重複すると `build_council_data.py` / `validate_data.py` がエラー |
| `cityId` | 必須 | string | `CITIES` に登録された9ID（`kasukabe`, `ageo`, `iruma`, `tokorozawa`, `hanno`, `sayama`, `tsurugashima`, `hidaka`, `kawajima`） |
| `meetingDate` | 任意 | string \| null | `YYYY-MM-DD`。不明時は `null`（推測で埋めない） |
| `session` | 必須 | string | 会期ラベル（例: `令和8年9月定例会`） |
| `category` | 任意 | string | 現行は主に `general-question` |
| `theme` | 任意 | string | 質問テーマ |
| `questionSummary` | 任意 | string | 質問要約 |
| `answerSummary` | 任意 | string | 答弁要約（`confirmed` のみ答弁本文ベースで記載） |
| `answererRole` | 任意 | string | 答弁者役職 |
| `stance` | 任意 | string | 市の姿勢 |
| `progress` | 任意 | string | 下記 `PROGRESS_BUCKETS` の21値。空/未指定時は `"未確認"` 扱い。未定義値は変換エラー |
| `pascoFields` | 任意 | string[] | 事業分野タグ |
| `facts` | 任意 | string[] | 公式資料で確認できた事実 |
| `unknowns` | 任意 | string[] | 未確認事項 |
| `officialUrl` | 必須 | string | `http://` または `https://`（新規は `https://` を優先） |
| `sources` | 任意 | object[] | `kind`（`minutes` / `question_notice` / `list` / `bulletin` / `committee_doc`）, `specificity`, `url`, `label` |
| `sourceTitle` | 任意 | string | 出典名 |
| `retrievedAt` | 任意 | string | 取得日時（ISO 8601） |
| `status` | 必須 | string | `confirmed`（答弁本文確認済） / `provisional`（質問内容まで） / `unknown`（題名のみ） |
| `inferences`, `contentHash` 等 | 任意 | any | 内部フィールド。変換時に除去される |

### 自動導出フィールド

1. `sessionKey`: 同一 `(cityId, session)` グループ内の `meetingDate[:7]` の最頻値（`YYYY-MM`）。全件 `meetingDate: null`（日程未確定の新会期）の場合は、アイテム側の明示 `sessionKey` または `--default-session-key` / `--session` 指定値を使用する。
2. `progressBucket`: `progress`（21表記）を6区分へ集約する（表示では元の `progress` も保持）。
   - `未確認`: `未確認`
   - `検討`: `検討`, `検討中`, `検討段階`, `協議`, `協議中`, `動向注視`, `要望継続`
   - `推進・進行`: `推進`, `進行中`, `実施中`, `継続`, `継続推進`, `段階的推進`, `試行`, `準備中`
   - `予算・発注`: `予算計上`, `発注中`
   - `困難・見送り`: `見送り`, `現時点では困難`
   - `記載あり`: `記載あり（市の姿勢参照）`
3. `closed`: `answerSummary` または `unknowns` に以下の6語のいずれかが含まれる場合 `"withdrawn"`（答弁なし・取り下げ等）を付与、それ以外は `null`。
   `質問取り消し`, `質問取り下げ`, `質問取り止め`, `取り消したため`, `取り下げのため`, `取り止めたため`
   `closed == "withdrawn"` の場合は `progress` / `progressBucket` を一律 `"未確認"` へ正規化する。

### 並び順

`(sessionKey, meetingDate or "", id)` の降順（新しい会期・会議日が先頭、同一会期内で日付不明項目は末尾）。

## 3. ID生成規則と `undated` ID（20件）

### 現行939件のID形式内訳

| パターン | 件数 | 内訳 |
|---|---:|---|
| `<cityId>_<YYYYMMDD>_<10桁hex>` | 919 | 9自治体すべて |
| `<cityId>_undated_<10桁hex>` | **20** | 日高市 **17件**、川島町 **3件** |

### 既存ハッシュの再現状況（誠実な明記）

- 現行939件の末尾10桁16進ハッシュを生成した元ロジック（入力列の組み合わせやソルト有無）はリポジトリ外にあり、公開データ項目からの完全一致再現は**未確認**。
- そのため、**既存IDは不変キーとして厳格に扱う**。

### 既存ID不変ルール（重要）

1. 12月定例会などの答弁確定（`provisional` / `unknown` → `confirmed`）で内容・URLを更新しても、**既存 `id` は絶対に変更しない**（`data/proposals.json` の `evidenceRefs.councils` 34参照のリンク切れを防ぐため）。
2. `*_undated_*` の項目について後日 `meetingDate` が判明した場合でも、`meetingDate` フィールドのみを更新し、**既存 `id` は変更しない**。
3. どうしてもIDを変更する必要がある場合は、影響する `evidenceRefs.councils` を同一PR内で更新し、`diff_report.py` で旧ID削除・新ID追加と理由を明示する。

### 新規採番時の標準決定論的ルール

今後、既存IDが存在しない新規質問を追加する場合は、以下の決定論的ルール（SHA-256先頭10桁）を用いる。

```python
import hashlib

def make_council_id(city_id: str, session: str, meeting_date: str | None,
                    theme: str, seq: int = 0) -> str:
    date_part = meeting_date.replace("-", "") if meeting_date else "undated"
    raw = f"{city_id}|{session}|{date_part}|{theme.strip()}|{seq}"
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:10]
    return f"{city_id}_{date_part}_{digest}"
```

- 同一会期・同一会議日・同一テーマで複数質問がある場合は `seq`（0, 1, 2...）で衝突を避ける。

### 現行 `undated` ID 全20件一覧（2026-12-29時点）

| # | `id` | `cityId` | `sessionKey` | `session` | `status` | `theme` |
|---:|---|---|---|---|---|---|
| 1 | `hidaka_undated_d9d54c068e` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 一級河川小畔川（別所橋から境橋間）の河川改修について |
| 2 | `hidaka_undated_ba54ab227f` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 街路樹の維持管理と安全対策について |
| 3 | `hidaka_undated_b10dd59e6e` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 公共下水道計画区域から浄化槽整備区域への見直しについて |
| 4 | `hidaka_undated_8e6d554016` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 酷暑など気候変化への対応（ひだかアリーナ空調・熱中症啓発） |
| 5 | `hidaka_undated_613b9785c1` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 生成AIの活用について |
| 6 | `hidaka_undated_5e6ff22347` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 道路・橋りょう・上下水道等生活インフラの老朽化整備について |
| 7 | `hidaka_undated_5763ae3809` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 商業施設立地奨励金の拡充について |
| 8 | `hidaka_undated_50d314e4ee` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 大谷沢地区農業集落排水事業について |
| 9 | `hidaka_undated_43a6c1a6cb` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | 災害時の避難生活・支援体制の見直しと改善について |
| 10 | `hidaka_undated_29ea8630d1` | `hidaka` | `2026-09` | 令和8年第4回定例会（9月） | `confirmed` | データセンターに関わる上下水道について |
| 11 | `hidaka_undated_c6e323a801` | `hidaka` | `2026-06` | 令和8年第3回定例会（6月） | `confirmed` | 多文化共生の視点を施策展開する仕組みづくりについて |
| 12 | `hidaka_undated_8b109d1fe0` | `hidaka` | `2026-06` | 令和8年第3回定例会（6月） | `confirmed` | 環境負荷の低い「食」の推進と災害時の食のニーズについて |
| 13 | `hidaka_undated_5cbdfed83e` | `hidaka` | `2026-06` | 令和8年第3回定例会（6月） | `confirmed` | 緑ある街並みを日高の地域資源と移住定住の魅力として育てる |
| 14 | `hidaka_undated_517a7868f1` | `hidaka` | `2026-06` | 令和8年第3回定例会（6月） | `confirmed` | 大規模データセンター建設について（協定締結後の市の関与） |
| 15 | `hidaka_undated_42ebb650b9` | `hidaka` | `2026-06` | 令和8年第3回定例会（6月） | `confirmed` | 巾着田の利活用について |
| 16 | `hidaka_undated_9277ff9aa3` | `hidaka` | `2026-03` | 令和8年第2回定例会（3月） | `confirmed` | 会計事務の効率化（電子化）について |
| 17 | `hidaka_undated_073834010d` | `hidaka` | `2026-03` | 令和8年第2回定例会（3月） | `confirmed` | 学童保育室の質と安全性（施設の危険箇所・長寿命化計画） |
| 18 | `kawajima_undated_c67ba7c54f` | `kawajima` | `2026-12` | 令和8年第6回定例会（12月） | `unknown` | 災害時における災害対策本部の対応について |
| 19 | `kawajima_undated_be95088e05` | `kawajima` | `2026-12` | 令和8年第6回定例会（12月） | `unknown` | ホテルの進出による町への税収と周辺整備について |
| 20 | `kawajima_undated_1b574d62e5` | `kawajima` | `2026-12` | 令和8年第6回定例会（12月） | `unknown` | 公共施設等へのネーミングライツ導入について |

## 4. 更新・再構築手順

### A. 標準手順: 自治体×会期単位の部分更新（`patch_council_session.py`）

他自治体・他会期・未言及レコード・パッチ未指定の手修正フィールドを保持したまま差分マージし、ステージング検証後に `data/council/<cityId>.json`（delta形式 `schemaVersion: 2`）・`data/council/index.json`・`data/manifest.json` を原子的置換する。

```bash
# 事前検証のみ（ファイルは書き換えない）
python3 scripts/patch_council_session.py \
  --city sayama --session 2026-09 --input patch.json --dry-run

# 本反映（data/council/<cityId>.json [delta], index.json, manifest.json を原子的更新）
python3 scripts/patch_council_session.py \
  --city sayama --session 2026-09 --input patch.json

# 公開正本（index.json + delta 9ファイル）から index.json と manifest.json のみ再構築
python3 scripts/patch_council_session.py --rebuild-index-only
```

- 既存レコードの読込・再構築は `scripts/council_loader.py` の `load_merged_council_by_city()` 経由で `index.json` + delta を合成して行う。
- 既存 `id` への更新は **フィールド単位マージ**（パッチ未指定キーの手修正を消さない）。
- `confirmed` → `provisional` / `unknown` 等の降格は既定でブロックされる（意図的降格のみ `--allow-status-downgrade`）。
- 同一パッチの2回実行は完全冪等（実質変更がなければ `retrievedAt` や `updatedAt` も更新しない）。
- `data/manifest.json` の `generatedAt` は `sync_manifest.build_manifest()` 経由で全5レイヤー `updatedAt` の最大値（`max()`）に統一される。

### B. 互換・一括変換手順（`build_council_data.py`）

外部一括JSONからの変換またはラウンドトリップ検証を行う場合のみ使用する（`data/council/<cityId>.json` は delta 形式で出力される）。

```bash
python3 scripts/build_council_data.py /path/to/internal-council.json
python3 scripts/build_ledger.py
python3 scripts/validate_data.py
python3 -m unittest discover -s tests -v
node tests/test_ui_critical_fixes.mjs
python3 scripts/diff_report.py --base HEAD --target WORKTREE
```

> **注意**: `build_council_data.py` もステージング＋原子的置換で書き込み、`data/manifest.json` の `generatedAt` は全5レイヤーの `updatedAt` の最大値（`max()`）として算出する（過去日付への巻き戻りを防ぐ）。

### C. 公開正本からの冪等性検証

```bash
python3 scripts/patch_council_session.py --rebuild-index-only
python3 scripts/sync_manifest.py --check
git diff --stat data/council/ data/manifest.json
```

差分が空であれば `data/council/index.json` および `data/manifest.json` は公開正本から完全冪等に再現されている。

## 5. 表記・メタデータ正規化ルール（2026-12-29追記）
- **`retrievedAt`**: 現行データセットでは一括生成（エクスポート）日時を記録している。個別レコードの最新確認日は会期単位の `state/collection-ledger.json`（`lastCheckedAt`）で管理し、次回更新以降に個別取得日時を導入する。
- **`pascoFields`**: 正規5分類（`インフラ管理`, `国土管理`, `防災・減災`, `環境保全`, `DX・分析`）に統一する（旧例外表記 `GIS／空間情報システム` → `DX・分析`、`測量・計測` → `国土管理`）。
- **`stance`**: 末尾句点なしの表記に統一する（`"未確認。"` → `"未確認"`）。
- **`closed: "withdrawn"`**: 取り下げ・取り消し・取り止め案件は `progress` / `progressBucket` を `"未確認"` に統一し、進捗フィルタ「記載あり」へ混入させない。
- **`answererRole`**: 自治体公式資料の表記差異（役職のみ・中黒併記・括弧併記・姓前置）は原典尊重のため現行維持とし、新規収録時は可能な範囲で「役職・氏名」形式（例: `都市整備部長・〇〇`）を推奨する。
- **公開テキスト**: 収集デバッグ語や内部ステータス名（`実ブラウザ`, `スニペット`, `VOICES`, `縦書き抽出`, `provisional`, `confirmed` 等）を公開フィールドに記述しない。
