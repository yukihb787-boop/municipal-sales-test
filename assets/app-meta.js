/* Auto-generated from config/app-meta.json by scripts/build_app_meta.py. Do not edit directly. */
(function (global) {
  "use strict";
  global.APP_META = {
  "schemaVersion": 1,
  "cities": [
    {
      "cityId": "kasukabe",
      "name": "春日部市"
    },
    {
      "cityId": "ageo",
      "name": "上尾市"
    },
    {
      "cityId": "iruma",
      "name": "入間市"
    },
    {
      "cityId": "tokorozawa",
      "name": "所沢市"
    },
    {
      "cityId": "hanno",
      "name": "飯能市"
    },
    {
      "cityId": "sayama",
      "name": "狭山市"
    },
    {
      "cityId": "tsurugashima",
      "name": "鶴ヶ島市"
    },
    {
      "cityId": "hidaka",
      "name": "日高市"
    },
    {
      "cityId": "kawajima",
      "name": "川島町"
    }
  ],
  "storageKeys": {
    "notes": "msl_v254_user_notes",
    "reports": "msl_v254_reports",
    "settings": "msl_v254_settings"
  },
  "decisionOptions": [
    {
      "id": "attack",
      "label": "攻める"
    },
    {
      "id": "defend",
      "label": "守る"
    },
    {
      "id": "nurture",
      "label": "育てる"
    },
    {
      "id": "watch",
      "label": "様子見"
    },
    {
      "id": "pass",
      "label": "見送り"
    }
  ],
  "layers": [
    {
      "key": "manifest",
      "label": "マニフェスト",
      "path": "data/manifest.json",
      "manifestKey": null
    },
    {
      "key": "plans",
      "label": "計画・施政方針",
      "path": "data/plans.json",
      "manifestKey": "plans"
    },
    {
      "key": "budgets",
      "label": "予算",
      "path": "data/budgets.json",
      "manifestKey": "budgets"
    },
    {
      "key": "bids",
      "label": "入札",
      "path": "data/bids.json",
      "manifestKey": "bids"
    },
    {
      "key": "proposals",
      "label": "営業仮説",
      "path": "data/proposals.json",
      "manifestKey": "proposals"
    },
    {
      "key": "councilIndex",
      "label": "議会一覧",
      "path": "data/council/index.json",
      "manifestKey": "council"
    }
  ],
  "requiredSourceLayerKeys": [
    "plans",
    "budgets",
    "bids",
    "proposals",
    "council"
  ],
  "planKeys": [
    "comprehensivePlan",
    "dxPlan",
    "mayorPolicy",
    "masterPlanPeriods"
  ],
  "planKeyLabels": {
    "comprehensivePlan": "総合計画",
    "dxPlan": "DX推進計画",
    "mayorPolicy": "施政方針",
    "masterPlanPeriods": "都市計画マスタープラン期間"
  },
  "councilStatusOrder": [
    "confirmed",
    "provisional",
    "unknown"
  ],
  "councilStatusMeta": {
    "confirmed": {
      "short": "答弁確認済",
      "label": "答弁確認済",
      "mdLabel": "答弁確認済",
      "desc": "答弁本文を確認済み",
      "cls": "badge-confirmed"
    },
    "provisional": {
      "short": "質問まで確認",
      "label": "質問まで確認",
      "mdLabel": "質問まで確認（答弁未確認）",
      "desc": "質問内容まで確認、答弁未確認",
      "cls": "badge-provisional"
    },
    "unknown": {
      "short": "題名のみ確認",
      "label": "題名のみ確認",
      "mdLabel": "題名のみ確認（答弁未確認）",
      "desc": "質問タイトルまで",
      "cls": "badge-unknown"
    },
    "withdrawn": {
      "short": "答弁なし（取り下げ等）",
      "label": "答弁なし（取り下げ等）",
      "mdLabel": "答弁なし（取り下げ等）",
      "desc": "質問が取り下げ・取り消し・取り止めとなり答弁が存在しないもの",
      "cls": "badge-closed"
    }
  },
  "policyStatusMeta": {
    "CONFIRMED": {
      "label": "施政方針: 確認済",
      "cls": "badge-ok"
    },
    "ACCEPTED_ALTERNATIVE": {
      "label": "施政方針: 代替資料",
      "cls": "badge-warn"
    },
    "UNACQUIRED": {
      "label": "施政方針: 未確認",
      "cls": "badge-unknown"
    }
  },
  "budgetStatusMeta": {
    "VERIFIED": {
      "label": "予算: 確認済",
      "cls": "badge-ok"
    },
    "NEEDS_REVALIDATION": {
      "label": "予算: 要再確認",
      "cls": "badge-warn"
    },
    "UNVERIFIED_CANDIDATE": {
      "label": "予算: 未特定",
      "cls": "badge-warn"
    },
    "UNKNOWN": {
      "label": "予算: 未確認",
      "cls": "badge-unknown"
    }
  },
  "proposalStateMeta": {
    "urgent": {
      "label": "急ぎ",
      "cls": "badge-urgent"
    },
    "nurture": {
      "label": "仕込み",
      "cls": "badge-nurture"
    },
    "ordered_follow": {
      "label": "既発注・フォロー（新規提案除外）",
      "cls": "badge-ordered"
    }
  },
  "confidenceMeta": {
    "高": {
      "label": "確度: 高",
      "cls": "badge-conf-high"
    },
    "中": {
      "label": "確度: 中",
      "cls": "badge-conf-mid"
    },
    "低": {
      "label": "確度: 低",
      "cls": "badge-conf-low"
    }
  },
  "productPriorityMeta": {
    "重点": {
      "label": "重点",
      "cls": "badge-urgent",
      "rank": 0
    },
    "通常": {
      "label": "通常",
      "cls": "badge-info",
      "rank": 1
    },
    "対象外": {
      "label": "対象外",
      "cls": "badge-unknown",
      "rank": 2
    }
  },
  "amountBasisLabels": {
    "total": "総額ベース",
    "monthly": "月額（総額ではない）",
    "unit": "単価契約（総額ではない）",
    "unknown": "総額未確認（賃貸借等）"
  },
  "amountBasisFallback": "金額形態未確認",
  "contractStatusLabels": {
    "UNKNOWN": "契約状況未確認（落札確認のみ・契約締結/履行は未確認）",
    "CONTRACT_AMOUNT_RECORDED": "調書に契約番号・契約金額記載あり（契約締結・履行状況は未確認）"
  },
  "exceptionStatusLabels": {
    "UNKNOWN": "未確認",
    "DELETED": "削除済"
  },
  "specificityMeta": {
    "direct": {
      "code": "direct",
      "label": "直リンク",
      "cls": "badge-spec-direct"
    },
    "list": {
      "code": "list",
      "label": "一覧",
      "cls": "badge-spec-list"
    },
    "portal": {
      "code": "portal",
      "label": "ポータルトップ",
      "cls": "badge-spec-portal"
    },
    "none": {
      "code": "none",
      "label": "URLなし",
      "cls": "badge-spec-none"
    }
  },
  "pascoFields": [
    "インフラ管理",
    "国土管理",
    "防災・減災",
    "環境保全",
    "DX・分析"
  ],
  "pascoFieldAliases": {
    "GIS／空間情報システム": "DX・分析",
    "測量・計測": "国土管理"
  },
  "blockedBidVerificationStatuses": [
    "NOT_FOUND_DELETE_RECOMMENDED",
    "SIMILAR_ONLY_HOLD"
  ],
  "validBidCategories": [
    "設計・調査・測量",
    "物品",
    "工事",
    "業務委託",
    "その他"
  ],
  "validBidContractStatuses": [
    "UNKNOWN",
    "CONTRACT_AMOUNT_RECORDED",
    "CONTRACTED",
    "COMPLETED"
  ],
  "validBidDirectLinkStatuses": [
    "direct_pdf_verified",
    "direct_page_verified",
    "list_page_verified",
    "portal_only"
  ],
  "validBidVerificationStatuses": [
    "VERIFIED",
    "VERIFIED_CORRECTED",
    "UNVERIFIED",
    "NOT_FOUND_DELETE_RECOMMENDED",
    "SIMILAR_ONLY_HOLD"
  ],
  "validCouncilSourceKinds": [
    "minutes",
    "question_notice",
    "list",
    "bulletin",
    "committee_doc"
  ],
  "validLedgerStates": [
    "complete",
    "complete_unverified_population",
    "partial",
    "pending_publication",
    "fetch_error",
    "not_attempted",
    "confirmed_zero"
  ],
  "forbiddenVisibleTokens": [
    "旧記載",
    "削除推奨",
    "既発注除外",
    "【2026-12-28判断】",
    "12/20新規"
  ],
  "forbiddenLegacyNoteTokens": [
    "PublicBrief",
    "旧記載",
    "削除推奨",
    "旧開札日",
    "旧レコード",
    "384210",
    "381055",
    "380112",
    "375201",
    "310421",
    "要判断枠",
    "2026-12-20新規追加"
  ],
  "forbiddenBidUrlTokens": [
    "KK402ShowAction",
    "KB402ShowAction",
    "KF000ShowAction"
  ],
  "forbiddenDebugTokens": [
    "実ブラウザ",
    "スニペット",
    "VOICES",
    "縦書き抽出",
    "抽出の乱れ",
    "statusはprovisional維持"
  ],
  "urlSpecificity": {
    "defaultFallback": "list",
    "directLinkStatusMap": {
      "direct_pdf_verified": "direct",
      "direct_page_verified": "direct",
      "list_page_verified": "list",
      "portal_only": "portal"
    },
    "portalExactPaths": [
      "",
      "/",
      "/index.html",
      "/index.htm"
    ],
    "portalPathSuffixes": [
      "/1840.htm"
    ],
    "portalPathContainsAndEndsWith": [
      {
        "contains": "densinyusatsu",
        "endsWith": [
          "/",
          "/index.html"
        ]
      }
    ],
    "listFullContains": [
      "g07_shitsumon.asp"
    ],
    "directPathRegexes": [
      "/nyusatsukekkaichiran/\\d+/\\d+\\.html$"
    ],
    "listPathContains": [
      "nyusatsukekkaichiran",
      "nyusatsu_keiyaku",
      "nyusatsu-keiyaku/kekka",
      "itaku_nyuusatsu"
    ],
    "directPathSuffixes": [
      ".pdf"
    ],
    "council": {
      "portalPathSuffixes": [
        "/pg/index.html"
      ],
      "portalExactPaths": [
        "/hidakacity_parliament/index.html"
      ],
      "directHostAndPathContains": [
        {
          "hostSuffix": "kaigiroku.net",
          "pathContains": [
            "minuteview",
            "spminuteview"
          ]
        },
        {
          "hostSuffix": "discussvision.net",
          "pathContains": [
            "speech.html"
          ]
        }
      ],
      "directFullContains": [
        "voices2/minutes.html"
      ],
      "directPathContains": [
        "voiweb.exe"
      ],
      "fallback": "list"
    }
  }
};
})(typeof window !== "undefined" ? window : globalThis);
