# 議会データ内部スキーマ・ID生成規則・再現手順

対象スクリプト: `scripts/build_council_data.py`
最終確認日: 2026-12-29（現行データ: 9自治体・939件、`confirmed: 673` / `provisional: 168` / `unknown: 98`）

## 1. 内部議会データの所在と分離方針

- **所在**: 内部議会データ（`build_council_data.py` の入力JSON）は**本リポジトリ外で管理**されており、Gitリポジトリには含まれない（2026-12-29時点、ワークスペース内にも未配置）。
- **分離理由**: 内部データには `inferences`（推論メモ）や `contentHash` 等の公開サイトへ出さないフィールドが含まれうるため、公開リポジトリと分離し、変換時に許可リスト（allowlist）で遮断する。
- **許可リスト制御**: `scripts/build_council_data.py` は以下の項目だけをコピーして公開JSONを生成する。入力に未知の内部フィールドが追加されても自動では漏洩しない。
  - `PUBLIC_FIELDS`（22項目、`data/council/<cityId>.json` へ出力）:
    `id`, `cityId`, `meetingDate`, `session`, `sessionKey`, `category`, `theme`, `questionSummary`, `answerSummary`, `answererRole`, `stance`, `progress`, `progressBucket`, `pascoFields`, `facts`, `unknowns`, `closed`, `officialUrl`, `sources`, `sourceTitle`, `retrievedAt`, `status`
  - `INDEX_FIELDS`（13項目、`data/council/index.json` へ出力）:
    `id`, `cityId`, `meetingDate`, `session`, `sessionKey`, `theme`, `questionSummary`, `answerSummary`, `progress`, `progressBucket`, `pascoFields`, `status`, `closed`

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
| `sources` | 任意 | object[] | `kind`（`minutes` / `question_notice` / `list`）, `specificity`, `url`, `label`（`confirmed` 673件に付与済） |
| `sourceTitle` | 任意 | string | 出典名 |
| `retrievedAt` | 任意 | string | 取得日時（ISO 8601） |
| `status` | 必須 | string | `confirmed`（答弁本文確認済） / `provisional`（質問内容まで） / `unknown`（題名のみ） |
| `inferences`, `contentHash` 等 | 任意 | any | 内部フィールド。変換時に除去される |

### 自動導出フィールド

1. `sessionKey`: 同一 `(cityId, session)` グループ内の `meetingDate[:7]` の最頻値（`YYYY-MM`）。`meetingDate` が `null` の項目も同じ会期グループのキーを継承する。
2. `progressBucket`: `progress`（21表記）を6区分へ集約する（表示では元の `progress` も保持）。
   - `未確認`: `未確認`
   - `検討`: `検討`, `検討中`, `検討段階`, `協議`, `協議中`, `動向注視`, `要望継続`
   - `推進・進行`: `推進`, `進行中`, `実施中`, `継続`, `継続推進`, `段階的推進`, `試行`, `準備中`
   - `予算・発注`: `予算計上`, `発注中`
   - `困難・見送り`: `見送り`, `現時点では困難`
   - `記載あり`: `記載あり（市の姿勢参照）`
3. `closed`: `answerSummary` または `unknowns` に以下の6語のいずれかが含まれる場合 `"withdrawn"`（答弁なし・取り下げ等）を付与、それ以外は `null`。
   `質問取り消し`, `質問取り下げ`, `質問取り止め`, `取り消したため`, `取り下げのため`, `取り止めたため`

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

## 4. 再現・再生成手順

### A. 内部議会JSONがある場合の通常再生成

```bash
python3 scripts/build_council_data.py /path/to/internal-council.json
python3 scripts/build_ledger.py
python3 scripts/validate_data.py
python3 -m unittest discover -s tests -v
node tests/test_ui_critical_fixes.mjs
python3 scripts/diff_report.py --base HEAD --target WORKTREE
```

> **注意**: `build_council_data.py` は `data/manifest.json` の `generatedAt` および `layers.council.updatedAt` を入力JSONの `updatedAt` で再生成する。`data/plans.json` / `budgets.json` / `bids.json` / `proposals.json` の `updatedAt` と件数は各ファイルから読み取って同期する。

### B. 公開ファイルからの冪等性検証（内部JSONが無い環境）

公開 `data/council/<cityId>.json` 9ファイルから入力互換JSONを一時ファイルへ再合成し、変換結果が完全一致するか検証できる。

```bash
python3 - <<'EOF'
import json, pathlib, tempfile
root = pathlib.Path("data/council")
items = []
updated = None
for city in json.loads((root / "index.json").read_text(encoding="utf-8"))["cities"]:
    d = json.loads((root / f"{city['cityId']}.json").read_text(encoding="utf-8"))
    updated = d.get("updatedAt")
    items.extend(d["items"])
out = pathlib.Path(tempfile.gettempdir()) / "council_roundtrip.json"
out.write_text(json.dumps({"updatedAt": updated, "items": items}, ensure_ascii=False), encoding="utf-8")
print("wrote", out, len(items), "updatedAt=", updated)
EOF
python3 scripts/build_council_data.py /tmp/council_roundtrip.json
git diff --stat data/council/ data/manifest.json
```

差分が空であれば変換ロジックは完全冪等（再実行後は `/tmp/council_roundtrip.json` を削除する）。

## 5. 表記・メタデータ正規化ルール（2026-12-29追記）
- **`retrievedAt`**: 現行データセットでは一括生成（エクスポート）日時を記録している。個別レコードの最新確認日は会期単位の `state/collection-ledger.json`（`lastCheckedAt`）で管理し、次回更新以降に個別取得日時を導入する。
- **`pascoFields`**: 正規5分類（`インフラ管理`, `国土管理`, `防災・減災`, `環境保全`, `DX・分析`）に統一する（旧例外表記 `GIS／空間情報システム` → `DX・分析`、`測量・計測` → `国土管理`）。
- **`stance`**: 末尾句点なしの表記に統一する（`"未確認。"` → `"未確認"`）。
- **`closed: "withdrawn"`**: 取り下げ・取り消し・取り止め案件は `progress` / `progressBucket` を `"未確認"` に統一し、進捗フィルタ「記載あり」へ混入させない。
- **`answererRole`**: 自治体公式資料の表記差異（役職のみ・中黒併記・括弧併記・姓前置）は原典尊重のため現行維持とし、新規収録時は可能な範囲で「役職・氏名」形式（例: `都市整備部長・〇〇`）を推奨する。
- **公開テキスト**: 収集デバッグ語や内部ステータス名（`実ブラウザ`, `スニペット`, `VOICES`, `縦書き抽出`, `provisional`, `confirmed` 等）を公開フィールドに記述しない。
