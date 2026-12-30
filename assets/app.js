(function () {
  "use strict";

  /* ==========================================================================
     1. Constants & Metadata (single source: config/app-meta.json -> app-meta.js)
     ========================================================================== */
  const APP_META = (typeof window !== "undefined" && window.APP_META) || null;
  if (!APP_META) {
    throw new Error("APP_META is not loaded. Ensure assets/app-meta.js loads before assets/app.js.");
  }

  const CITY_ORDER = APP_META.cities;
  const CITY_ID_SET = new Set(CITY_ORDER.map(function (c) { return c.cityId; }));

  const LAYER_SPECS = APP_META.layers;
  const STORAGE_KEYS = APP_META.storageKeys;
  const DECISION_OPTIONS = APP_META.decisionOptions;

  const COUNCIL_STATUS_ORDER = APP_META.councilStatusOrder;
  const COUNCIL_SORT_DEFAULT = "confirmed_first";
  const ACTIVITY_SORT_DEFAULT = "priority";
  const ACTIVITY_DAY_MS = 86400000;
  const ACTIVITY_DEFAULT_CADENCE_DAYS = {
    bids: 14,
    budgets: 92,
    plans: 183,
    proposals: 31
  };
  const ACTIVITY_HOLIDAY_WINDOWS = [
    {
      id: "year_end_new_year",
      enabled: true,
      monthDayStart: "12-29",
      monthDayEnd: "01-03",
      shiftDays: 5
    }
  ];
  const ACTIVITY_LAYER_DEFS = [
    { key: "council", label: "議会" },
    { key: "bids", label: "入札" },
    { key: "budgets", label: "予算" },
    { key: "plans", label: "計画" },
    { key: "proposals", label: "仮説" }
  ];
  const ACTIVITY_PLAN_SECTIONS = ["comprehensivePlan", "dxPlan", "mayorPolicy"];
  const ACTIVITY_ALERT_META = {
    overdue: { label: "期限超過", cls: "badge-fail", rowCls: "activity-row-overdue", rank: 0 },
    approaching: { label: "期限接近", cls: "badge-warn", rowCls: "activity-row-approaching", rank: 1 },
    unknown: { label: "未確認", cls: "badge-unknown", rowCls: "activity-row-unknown", rank: 2 },
    ok: { label: "正常", cls: "badge-ok", rowCls: "activity-row-ok", rank: 3 }
  };

  const COUNCIL_STATUS_META = APP_META.councilStatusMeta;
  const POLICY_STATUS_META = APP_META.policyStatusMeta;
  const BUDGET_STATUS_META = APP_META.budgetStatusMeta;
  const PROPOSAL_STATE_META = APP_META.proposalStateMeta;
  const CONFIDENCE_META = APP_META.confidenceMeta;
  const PLAN_KEY_LABELS = APP_META.planKeyLabels;
  const BLOCKED_BID_STATUS_SET = new Set(APP_META.blockedBidVerificationStatuses || []);

  const COUNCIL_PAGE_SIZE = 50;
  const BID_PAGE_SIZE = 50;
  const OFFLINE_SAVE_CONCURRENCY = 4;
  const APP_EXPORT_SCRIPT_PATH = "assets/app-export.js";
  const BID_VERIFICATION_STATUS_META = APP_META.bidVerificationStatusMeta || {};
  const PRODUCT_KEYWORDS_PATH = "config/product-keywords.json";
  const COLLECTION_LEDGER_PATH = "state/collection-ledger.json";
  const REVIEW_QUEUE_PATH = "state/proposal-review-summary.json";
  const PRODUCT_PRIORITY_META = {};
  const PRODUCT_PRIORITY_RANK = {};
  Object.keys(APP_META.productPriorityMeta || {}).forEach(function (k) {
    const entry = APP_META.productPriorityMeta[k];
    PRODUCT_PRIORITY_META[k] = { label: entry.label, cls: entry.cls };
    PRODUCT_PRIORITY_RANK[k] = entry.rank;
  });

  /* ==========================================================================
     2. Safe Storage Wrapper (msl_v254_* compatible)
     ========================================================================== */
  const SafeStorage = (function () {
    const memoryFallback = {};
    let available = false;
    try {
      const probe = "__msl_v3_probe__";
      window.localStorage.setItem(probe, "1");
      window.localStorage.removeItem(probe);
      available = true;
    } catch (e) {
      available = false;
    }

    return {
      isAvailable: function () { return available; },
      getItem: function (key) {
        if (available) {
          try {
            return window.localStorage.getItem(key);
          } catch (e) {
            return Object.prototype.hasOwnProperty.call(memoryFallback, key) ? memoryFallback[key] : null;
          }
        }
        return Object.prototype.hasOwnProperty.call(memoryFallback, key) ? memoryFallback[key] : null;
      },
      setItem: function (key, val) {
        memoryFallback[key] = String(val);
        if (available) {
          try {
            window.localStorage.setItem(key, String(val));
            return true;
          } catch (e) {
            return false;
          }
        }
        return false;
      },
      removeItem: function (key) {
        delete memoryFallback[key];
        if (available) {
          try {
            window.localStorage.removeItem(key);
          } catch (e) {
            // ignore
          }
        }
      }
    };
  })();

  function loadJsonStorage(key, fallback) {
    try {
      const raw = SafeStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed !== null && typeof parsed === "object" ? parsed : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function saveJsonStorage(key, val) {
    SafeStorage.setItem(key, JSON.stringify(val));
  }

  /* ==========================================================================
     3. Application State
     ========================================================================== */
  const state = {
    data: {
      manifest: null,
      plans: null,
      budgets: null,
      bids: null,
      proposals: null,
      councilIndex: null,
      ledger: null,
      reviewQueue: null
    },
    backlinks: {
      bidToProposals: new Map(),
      councilToProposals: new Map()
    },
    searchCache: {
      bidsSorted: [],
      bidsByCity: new Map(),
      bidByRecordKey: new Map(),
      bidByControlNo: new Map(),
      bidSearchHay: new WeakMap(),
      councilSortedNewest: [],
      councilSortedConfirmedFirst: [],
      councilByCity: new Map(),
      councilByCityNewest: new Map(),
      councilByCityConfirmedFirst: new Map(),
      councilById: new Map(),
      councilSearchHay: new WeakMap()
    },
    generationBannerDismissed: false,
    loadErrors: {},
    cityNameMap: new Map(CITY_ORDER.map(function (c) { return [c.cityId, c.name]; })),
    councilDetails: {}, // cityId -> { status, data, map, error }
    bidDetails: {}, // cityId -> { status, data, mapByRecordKey, mapByControlNo, error, promise }
    ledgerLoad: { status: "idle", promise: null },
    productKeywords: { status: "idle", data: null, error: "", promise: null },
    productKeywordsQuery: "",
    productKeywordsPriority: "all",
    route: { view: "home", cityId: "", params: {} },
    councilFilter: { city: "", session: "", status: "", field: "", progress: "", q: "", sort: COUNCIL_SORT_DEFAULT },
    councilLimit: COUNCIL_PAGE_SIZE,
    councilFilterKey: "",
    proposalFilter: { city: "", state: "" },
    bidFilter: { city: "", category: "", verification: "", q: "" },
    bidLimit: BID_PAGE_SIZE,
    bidFilterKey: "",
    activityFilter: { city: "", sort: ACTIVITY_SORT_DEFAULT },
    notes: loadJsonStorage(STORAGE_KEYS.notes, {}),
    settings: loadJsonStorage(STORAGE_KEYS.settings, {}),
    pendingImport: null,
    offlineSaveInProgress: false,
    nav: {
      seq: 0,
      currentId: 0,
      currentHash: "",
      prevHash: "",
      prevView: "",
      scrollByNavId: {},
      scrollByRoute: {},
      isRestoringScroll: false
    },
    modal: {
      open: false,
      type: "",
      itemId: "",
      cityId: "",
      reqSeq: 0,
      lastFocus: null,
      stack: [],
      memoDirty: false,
      historyDepth: 0
    },
    ime: {
      council: false,
      bid: false,
      productKeywords: false
    },
    debounceTimers: {
      council: null,
      bid: null,
      memo: null,
      productKeywords: null
    },
    toastTimer: null,
    initialLoaded: false
  };

  /* ==========================================================================
     4. Utility Helpers (XSS-safe, URL-safe, Formatting)
     ========================================================================== */
  function escapeHtml(val) {
    if (val === null || val === undefined) return "";
    return String(val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeHttpUrl(url) {
    if (typeof url !== "string") return "";
    const trimmed = url.trim();
    if (!trimmed) return "";
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.href;
      }
      return "";
    } catch (e) {
      return "";
    }
  }

  const SPECIFICITY_META = APP_META.specificityMeta;
  const VALID_SPECIFICITY_SET = new Set(["direct", "list", "portal"]);
  const URL_SPEC_RULES = APP_META.urlSpecificity;
  const DIRECT_PATH_REGEXES = (URL_SPEC_RULES.directPathRegexes || []).map(function (pat) {
    return new RegExp(pat, "i");
  });

  function lookupItemSpecificity(item, safeUrl, layer, statusMap) {
    if (!item || typeof item !== "object") return "";
    const srcs = Array.isArray(item.sources) ? item.sources : [];
    for (let si = 0; si < srcs.length; si += 1) {
      const s = srcs[si];
      if (s && safeHttpUrl(s.url) === safeUrl && VALID_SPECIFICITY_SET.has(s.specificity)) {
        return s.specificity;
      }
    }
    const dls = item.directLinkStatus;
    if (typeof dls === "string" && Object.prototype.hasOwnProperty.call(statusMap, dls)) {
      if (layer === "bids" || safeHttpUrl(item.officialUrl) === safeUrl) {
        return statusMap[dls];
      }
    }
    return "";
  }

  function classifyUrlSpecificity(url, layer, item) {
    const safe = safeHttpUrl(url);
    if (!safe) return "none";

    const statusMap = URL_SPEC_RULES.directLinkStatusMap || {};
    // 1. Data-side metadata (highest priority)
    const itemHit = lookupItemSpecificity(item, safe, layer, statusMap);
    if (itemHit) return itemHit;

    // 2. Layer-level data-side lookup when item is omitted
    if (layer === "budgets") {
      const budgetItems = (state.data && state.data.budgets && Array.isArray(state.data.budgets.items))
        ? state.data.budgets.items
        : [];
      for (let bi = 0; bi < budgetItems.length; bi += 1) {
        const bObj = budgetItems[bi];
        const hit = lookupItemSpecificity(bObj, safe, layer, statusMap);
        if (hit) return hit;
        if (bObj && safeHttpUrl(bObj.officialUrl) === safe) return "list";
      }
    } else if (layer === "bids") {
      const bidItems = (state.data && state.data.bids && Array.isArray(state.data.bids.items))
        ? state.data.bids.items
        : [];
      for (let bi = 0; bi < bidItems.length; bi += 1) {
        const hit = lookupItemSpecificity(bidItems[bi], safe, layer, statusMap);
        if (hit) return hit;
      }
    } else if (layer === "council" && state.councilDetails) {
      const cKeys = Object.keys(state.councilDetails);
      for (let ki = 0; ki < cKeys.length; ki += 1) {
        const entry = state.councilDetails[cKeys[ki]];
        if (!entry || entry.status !== "loaded" || !entry.data || !Array.isArray(entry.data.items)) continue;
        const cItems = entry.data.items;
        for (let ci = 0; ci < cItems.length; ci += 1) {
          const hit = lookupItemSpecificity(cItems[ci], safe, layer, statusMap);
          if (hit) return hit;
        }
      }
    }

    let parsed;
    try {
      parsed = new URL(safe);
    } catch (e) {
      return "none";
    }
    const path = (parsed.pathname || "/").toLowerCase();
    const host = (parsed.hostname || "").toLowerCase();
    const full = safe.toLowerCase();

    // 3. Shared URL rules from config/app-meta.json (legacy dead actions removed)
    if ((URL_SPEC_RULES.portalExactPaths || []).indexOf(path) !== -1) {
      return "portal";
    }
    const containsRules = URL_SPEC_RULES.portalPathContainsAndEndsWith || [];
    for (let i = 0; i < containsRules.length; i += 1) {
      const r = containsRules[i];
      if (r.contains && path.indexOf(r.contains) !== -1) {
        const ends = r.endsWith || [];
        if (ends.some(function (e) { return path.endsWith(e); })) return "portal";
      }
    }
    if ((URL_SPEC_RULES.portalPathSuffixes || []).some(function (s) { return path.endsWith(s); })) {
      return "portal";
    }
    if ((URL_SPEC_RULES.listFullContains || []).some(function (t) { return full.indexOf(t) !== -1; })) {
      return "list";
    }
    if (DIRECT_PATH_REGEXES.some(function (rx) { return rx.test(path); })) {
      return "direct";
    }
    if ((URL_SPEC_RULES.listPathContains || []).some(function (t) { return path.indexOf(t) !== -1; })) {
      return "list";
    }

    // 4. Layer-specific rules & safe fallback (never defaults to "direct")
    if (layer === "council") {
      const cRules = URL_SPEC_RULES.council || {};
      if ((cRules.portalExactPaths || []).indexOf(path) !== -1) return "portal";
      if ((cRules.portalPathSuffixes || []).some(function (s) { return path.endsWith(s); })) return "portal";
      const hRules = cRules.directHostAndPathContains || [];
      for (let i = 0; i < hRules.length; i += 1) {
        const hr = hRules[i];
        const hs = (hr.hostSuffix || "").toLowerCase();
        if (hs && (host === hs || host.endsWith("." + hs))) {
          if ((hr.pathContains || []).some(function (pc) { return path.indexOf(pc) !== -1; })) {
            return "direct";
          }
        }
      }
      if ((cRules.directFullContains || []).some(function (t) { return full.indexOf(t) !== -1; })) return "direct";
      if ((cRules.directPathContains || []).some(function (t) { return path.indexOf(t) !== -1; })) return "direct";
      return cRules.fallback || "list";
    }

    if ((URL_SPEC_RULES.directPathSuffixes || []).some(function (s) { return path.endsWith(s); })) {
      return "direct";
    }
    return URL_SPEC_RULES.defaultFallback || "list";
  }

  function renderSpecificityBadge(url, layer, item) {
    const code = classifyUrlSpecificity(url, layer, item);
    const meta = SPECIFICITY_META[code] || SPECIFICITY_META.none;
    return '<span class="badge ' + escapeHtml(meta.cls) + '">' + escapeHtml(meta.label) + '</span>';
  }

  function renderExternalLink(url, label, cls, layer, item) {
    const safe = safeHttpUrl(url);
    if (!safe) {
      return '<span class="source-link-wrap"><span class="muted-text">出典URL未確認</span>' +
        '<span class="badge ' + SPECIFICITY_META.none.cls + '">' + SPECIFICITY_META.none.label + '</span></span>';
    }
    const clsAttr = cls ? ' class="' + escapeHtml(cls) + '"' : "";
    return '<span class="source-link-wrap">' +
      '<a href="' + escapeHtml(safe) + '" target="_blank" rel="noopener noreferrer"' + clsAttr + '>' + escapeHtml(label || safe) + '</a>' +
      renderSpecificityBadge(safe, layer, item) +
    '</span>';
  }

  function renderBidPortalCopyButton(b, customLabel) {
    if (!b || !b.controlNo) return "";
    const safe = safeHttpUrl(b.officialUrl);
    if (!safe || classifyUrlSpecificity(safe, "bids", b) !== "portal") return "";
    const label = customLabel || ("管理番号(" + b.controlNo + ")コピー＋ポータルを開く");
    return '<button type="button" class="btn btn-primary btn-portal-copy" ' +
      'data-copy-open-bid-portal="1" ' +
      'data-control-no="' + escapeHtml(b.controlNo) + '" ' +
      'data-portal-url="' + escapeHtml(safe) + '" ' +
      'data-bid-category="' + escapeHtml(b.category || "") + '">' +
      escapeHtml(label) +
    '</button>';
  }

  function handleCopyAndOpenBidPortal(controlNo, portalUrl, category) {
    const safe = safeHttpUrl(portalUrl);
    if (!controlNo) return;
    const catHint = category ? "（区分: " + category + "）" : "";
    if (navigator.onLine === false) {
      copyToClipboard(controlNo, "オフラインのためポータルは開けません。管理番号 " + controlNo + " をコピーしました");
      return;
    }
    copyToClipboard(controlNo, "管理番号 " + controlNo + " をコピーしました。ポータルを開きます" + catHint);
    if (safe) {
      window.open(safe, "_blank", "noopener,noreferrer");
    }
  }

  function getBidKey(b) {
    return (b && (b.recordKey || b.controlNo)) || "";
  }

  function rebuildSearchCaches() {
    const bidsItems = (state.data.bids && Array.isArray(state.data.bids.items))
      ? state.data.bids.items
      : [];
    const bidsSorted = sortBidsByOpenDateDesc(bidsItems);
    const bidsByCity = new Map();
    const bidByRecordKey = new Map();
    const bidByControlNo = new Map();
    const bidSearchHay = new WeakMap();

    bidsSorted.forEach(function (b) {
      if (!b || typeof b !== "object") return;
      if (b.recordKey) bidByRecordKey.set(b.recordKey, b);
      if (b.controlNo) {
        if (!bidByControlNo.has(b.controlNo)) bidByControlNo.set(b.controlNo, []);
        bidByControlNo.get(b.controlNo).push(b);
      }
      if (b.cityId) {
        if (!bidsByCity.has(b.cityId)) bidsByCity.set(b.cityId, []);
        bidsByCity.get(b.cityId).push(b);
      }
      bidSearchHay.set(
        b,
        normalizeText(
          (b.title || "") + " " +
          (b.winner || "") + " " +
          (b.winnerCorpNo || "") + " " +
          (b.controlNo || "") + " " +
          (b.office || "") + " " +
          getCityName(b.cityId)
        )
      );
    });

    const councilItems = (state.data.councilIndex && Array.isArray(state.data.councilIndex.items))
      ? state.data.councilIndex.items
      : [];
    const councilSortedNewest = sortCouncilItems(councilItems, "newest");
    const councilSortedConfirmedFirst = sortCouncilItems(councilItems, "confirmed_first");
    const councilByCity = new Map();
    const councilByCityNewest = new Map();
    const councilByCityConfirmedFirst = new Map();
    const councilById = new Map();
    const councilSearchHay = new WeakMap();

    councilSortedNewest.forEach(function (it) {
      if (!it || typeof it !== "object") return;
      if (it.id) councilById.set(it.id, it);
      if (it.cityId) {
        if (!councilByCity.has(it.cityId)) councilByCity.set(it.cityId, []);
        councilByCity.get(it.cityId).push(it);
        if (!councilByCityNewest.has(it.cityId)) councilByCityNewest.set(it.cityId, []);
        councilByCityNewest.get(it.cityId).push(it);
      }
      councilSearchHay.set(
        it,
        normalizeText(
          (it.theme || "") + " " +
          (it.questionSummary || "") + " " +
          (it.answerSummary || "")
        )
      );
    });
    councilSortedConfirmedFirst.forEach(function (it) {
      if (!it || typeof it !== "object" || !it.cityId) return;
      if (!councilByCityConfirmedFirst.has(it.cityId)) councilByCityConfirmedFirst.set(it.cityId, []);
      councilByCityConfirmedFirst.get(it.cityId).push(it);
    });

    state.searchCache = {
      bidsSorted: bidsSorted,
      bidsByCity: bidsByCity,
      bidByRecordKey: bidByRecordKey,
      bidByControlNo: bidByControlNo,
      bidSearchHay: bidSearchHay,
      councilSortedNewest: councilSortedNewest,
      councilSortedConfirmedFirst: councilSortedConfirmedFirst,
      councilByCity: councilByCity,
      councilByCityNewest: councilByCityNewest,
      councilByCityConfirmedFirst: councilByCityConfirmedFirst,
      councilById: councilById,
      councilSearchHay: councilSearchHay
    };
  }

  function getBidSearchHay(b) {
    if (!b || typeof b !== "object") return "";
    const cached = state.searchCache.bidSearchHay.get(b);
    if (cached !== undefined) return cached;
    const val = normalizeText(
      (b.title || "") + " " +
      (b.winner || "") + " " +
      (b.winnerCorpNo || "") + " " +
      (b.controlNo || "") + " " +
      (b.office || "") + " " +
      getCityName(b.cityId)
    );
    state.searchCache.bidSearchHay.set(b, val);
    return val;
  }

  function getCouncilSearchHay(it) {
    if (!it || typeof it !== "object") return "";
    const cached = state.searchCache.councilSearchHay.get(it);
    if (cached !== undefined) return cached;
    const val = normalizeText(
      (it.theme || "") + " " +
      (it.questionSummary || "") + " " +
      (it.answerSummary || "")
    );
    state.searchCache.councilSearchHay.set(it, val);
    return val;
  }

  function findBidByRef(ref, cityId) {
    if (typeof ref !== "string" || !ref.trim()) return null;
    const key = ref.trim();
    const sc = state.searchCache;
    if (sc && sc.bidByRecordKey && sc.bidByRecordKey.size > 0) {
      if (sc.bidByRecordKey.has(key)) return sc.bidByRecordKey.get(key);
      const hits = sc.bidByControlNo.get(key) || [];
      if (hits.length === 1) return hits[0];
      if (hits.length > 1 && cityId) {
        const cityHits = hits.filter(function (b) { return b.cityId === cityId; });
        if (cityHits.length === 1) return cityHits[0];
      }
      return null;
    }
    const items = (state.data.bids && state.data.bids.items) || [];
    const byRk = items.find(function (b) { return b && b.recordKey === key; });
    if (byRk) return byRk;
    const byCno = items.filter(function (b) { return b && b.controlNo === key; });
    if (byCno.length === 1) return byCno[0];
    if (byCno.length > 1 && cityId) {
      const cityHits = byCno.filter(function (b) { return b.cityId === cityId; });
      if (cityHits.length === 1) return cityHits[0];
    }
    return null;
  }

  function buildEvidenceBacklinks() {
    const bidMap = new Map();
    const councilMap = new Map();
    const proposals = (state.data.proposals && state.data.proposals.items) || [];
    proposals.forEach(function (p) {
      const refs = p && p.evidenceRefs;
      if (!refs || typeof refs !== "object") return;
      (Array.isArray(refs.bids) ? refs.bids : []).forEach(function (bref) {
        const resolved = findBidByRef(bref, p.cityId);
        const key = (resolved && getBidKey(resolved)) || bref;
        if (!bidMap.has(key)) bidMap.set(key, []);
        bidMap.get(key).push(p);
      });
      (Array.isArray(refs.councils) ? refs.councils : []).forEach(function (cid) {
        if (!councilMap.has(cid)) councilMap.set(cid, []);
        councilMap.get(cid).push(p);
      });
    });
    state.backlinks.bidToProposals = bidMap;
    state.backlinks.councilToProposals = councilMap;
  }

  function getProposalEvidenceCounts(p) {
    const refs = (p && p.evidenceRefs) || {};
    const plans = Array.isArray(refs.plans) ? refs.plans.length : 0;
    const budgets = Array.isArray(refs.budgets) ? refs.budgets.length : 0;
    const bids = Array.isArray(refs.bids) ? refs.bids.length : 0;
    const councils = Array.isArray(refs.councils) ? refs.councils.length : 0;
    return {
      plans: plans,
      budgets: budgets,
      bids: bids,
      councils: councils,
      total: plans + budgets + bids + councils
    };
  }

  function findBidByControlNo(controlNo, cityId) {
    return findBidByRef(controlNo, cityId);
  }

  function findCouncilIndexById(councilId) {
    if (state.searchCache && state.searchCache.councilById && state.searchCache.councilById.size > 0) {
      return state.searchCache.councilById.get(councilId) || null;
    }
    const items = (state.data.councilIndex && state.data.councilIndex.items) || [];
    return items.find(function (c) { return c.id === councilId; }) || null;
  }

  function findPlanByRef(planRef) {
    if (typeof planRef !== "string" || planRef.indexOf(":") === -1) return null;
    const parts = planRef.split(":");
    const cityId = parts[0];
    const key = parts[1];
    const planObj = ((state.data.plans && state.data.plans.items) || []).find(function (x) { return x.cityId === cityId; });
    if (!planObj || !planObj[key]) return null;
    return { cityId: cityId, key: key, planObj: planObj, section: planObj[key] };
  }

  function findPlanSourceForRef(proposal, planRef) {
    const list = proposal && Array.isArray(proposal.planSources) ? proposal.planSources : [];
    return list.find(function (s) { return s && s.ref === planRef; }) || null;
  }

  function buildPdfPageUrl(pdfUrl, pdfPage) {
    const safe = safeHttpUrl(pdfUrl);
    if (!safe) return "";
    if (typeof pdfPage === "number" && Number.isInteger(pdfPage) && pdfPage >= 1) {
      return safe.replace(/#.*$/, "") + "#page=" + String(pdfPage);
    }
    return safe;
  }

  function formatPdfPageBadgeText(src) {
    if (!src || typeof src.pdfPage !== "number" || !Number.isInteger(src.pdfPage) || src.pdfPage < 1) {
      return "";
    }
    let text = "公式PDF p." + String(src.pdfPage);
    if (src.printedPage !== null && src.printedPage !== undefined && String(src.printedPage).trim() !== "") {
      const printed = String(src.printedPage).trim();
      if (printed !== String(src.pdfPage)) {
        text += "（印字p." + printed + "）";
      }
    }
    return text;
  }

  function renderVerificationNoteDisclosure(note, summaryLabel) {
    const text = note ? String(note).trim() : "";
    if (!text) return "";
    return '<details class="disclosure verification-note-disclosure mt-8">' +
      '<summary>' + escapeHtml(summaryLabel || "データ検証注記") + '</summary>' +
      '<div class="disclosure-body"><p class="notice-note">' + escapeHtml(text) + '</p></div>' +
    '</details>';
  }

  function renderPlanSectionMetaAndLinks(sec, label) {
    if (!sec || typeof sec !== "object") {
      return '<div class="plan-links-row mt-8"><span class="badge badge-spec-none">公式URL未登録</span></div>';
    }
    const links = [];
    const pageUrl = safeHttpUrl(sec.url);
    const pdfUrl = safeHttpUrl(sec.pdfUrl);
    if (pageUrl) {
      links.push(renderExternalLink(pageUrl, label + "公式ページ", "", "plans"));
    }
    if (pdfUrl && pdfUrl !== pageUrl) {
      links.push(renderExternalLink(pdfUrl, "公式PDF", "", "plans"));
    }
    const metaParts = [];
    if (sec.retrievedAt) metaParts.push("確認日: " + sec.retrievedAt);

    let html = "";
    if (metaParts.length) {
      html += '<p class="item-body-sub mt-8">' + escapeHtml(metaParts.join(" ／ ")) + '</p>';
    }
    if (links.length) {
      html += '<div class="plan-links-row mt-8">' + links.join(" ") +
        (!pdfUrl ? ' <span class="badge badge-neutral">PDFなし</span>' : "") +
      '</div>';
    } else {
      html += '<div class="plan-links-row mt-8"><span class="badge badge-spec-none">公式URL未登録</span></div>';
    }
    html += renderVerificationNoteDisclosure(sec.verificationNote);
    return html;
  }

  function findBudgetByCityId(cityId) {
    const items = (state.data.budgets && state.data.budgets.items) || [];
    return items.find(function (b) { return b.cityId === cityId; }) || null;
  }

  function getCouncilRetrievedDate(councilId) {
    if (!councilId) return "";
    const keys = Object.keys(state.councilDetails || {});
    for (let i = 0; i < keys.length; i += 1) {
      const entry = state.councilDetails[keys[i]];
      if (entry && entry.status === "loaded" && entry.map && entry.map.has(councilId)) {
        const item = entry.map.get(councilId);
        if (item && typeof item.retrievedAt === "string" && item.retrievedAt.length >= 10) {
          return item.retrievedAt.slice(0, 10);
        }
      }
    }
    return "";
  }

  function getProposalFreshness(p) {
    const propUpdated = (state.data.proposals && state.data.proposals.updatedAt) || "";
    const bidsUpdated = (state.data.bids && state.data.bids.updatedAt) || "";
    const budgetsUpdated = (state.data.budgets && state.data.budgets.updatedAt) || "";
    const plansUpdated = (state.data.plans && state.data.plans.updatedAt) || "";
    const lastVerified = p && typeof p.lastVerifiedAt === "string" ? p.lastVerifiedAt.trim() : "";
    const baseDate = lastVerified || propUpdated;
    const refs = (p && p.evidenceRefs && typeof p.evidenceRefs === "object") ? p.evidenceRefs : {};
    const staleLayers = [];
    const staleDetails = [];
    const newerBids = [];

    // 1. plans (per section retrievedAt)
    const planRefs = Array.isArray(refs.plans) ? refs.plans : [];
    let planStale = false;
    if (baseDate) {
      planRefs.forEach(function (pref) {
        const found = findPlanByRef(pref);
        const secDate = (found && found.section && found.section.retrievedAt) || plansUpdated;
        if (secDate && secDate > baseDate) {
          planStale = true;
          staleDetails.push("計画 " + pref + " (" + secDate + ")");
        }
      });
    }
    if (planStale) staleLayers.push("計画");

    // 2. budgets (per-city updatedAt when proposal references budgets)
    const budgetRefs = Array.isArray(refs.budgets) ? refs.budgets : [];
    if (baseDate && budgetRefs.length > 0) {
      let budgetStale = false;
      const seenBudgetCities = new Set();
      budgetRefs.forEach(function (bref) {
        const bObj = findBudgetByCityId(bref) || findBudgetByCityId(p && p.cityId);
        const targetCid = (bObj && bObj.cityId) || bref;
        if (seenBudgetCities.has(targetCid)) return;
        seenBudgetCities.add(targetCid);
        const bDate = (bObj && bObj.updatedAt) || budgetsUpdated;
        if (bDate && bDate > baseDate) {
          budgetStale = true;
          staleDetails.push("予算 (" + bDate + ")");
        }
      });
      if (budgetStale) staleLayers.push("予算");
    }

    // 3. bids (per referenced bid openDate)
    const bidRefs = Array.isArray(refs.bids) ? refs.bids : [];
    bidRefs.forEach(function (bref) {
      const b = findBidByRef(bref, p && p.cityId);
      if (b && b.openDate && baseDate && b.openDate > baseDate) {
        newerBids.push({ controlNo: b.controlNo || bref, recordKey: b.recordKey || bref, openDate: b.openDate });
        staleDetails.push("入札 " + (b.controlNo || bref) + " (" + b.openDate + ")");
      }
    });
    if (newerBids.length > 0) staleLayers.push("入札");

    // 4. councils (detail retrievedAt if loaded)
    const councilRefs = Array.isArray(refs.councils) ? refs.councils : [];
    let councilStale = false;
    if (baseDate) {
      councilRefs.forEach(function (cid) {
        const cDate = getCouncilRetrievedDate(cid);
        if (cDate && cDate > baseDate) {
          councilStale = true;
          staleDetails.push("議会 " + cid + " (" + cDate + ")");
        }
      });
    }
    if (councilStale) staleLayers.push("議会");

    // 5. review queue items linked to this proposal
    const qItems = (state.data.reviewQueue && Array.isArray(state.data.reviewQueue.items))
      ? state.data.reviewQueue.items
      : [];
    const pid = p && p.id ? p.id : "";
    const openReviewItems = pid
      ? qItems.filter(function (q) {
          return q && q.proposalId === pid && (q.status === "open" || q.status === "in_review");
        })
      : [];
    const hasOrderedRisk = openReviewItems.some(function (q) { return Boolean(q.orderedRisk); });
    const layerBidLag = Boolean(propUpdated && bidsUpdated && propUpdated < bidsUpdated);
    const isStale = staleLayers.length > 0 || openReviewItems.length > 0;

    return {
      baseDate: baseDate,
      lastVerified: lastVerified,
      propUpdated: propUpdated,
      bidsUpdated: bidsUpdated,
      layerBidLag: layerBidLag,
      staleLayers: staleLayers,
      staleDetails: staleDetails,
      newerBids: newerBids,
      openReviewItems: openReviewItems,
      hasOrderedRisk: hasOrderedRisk,
      isStale: isStale
    };
  }

  function normalizeText(str) {
    if (str === null || str === undefined) return "";
    return String(str).normalize("NFKC").toLowerCase();
  }

  function splitQueryTokens(q) {
    const norm = normalizeText(q).trim();
    if (!norm) return [];
    return norm.split(/[\s\u3000]+/).filter(Boolean);
  }

  function getCityName(cityId) {
    if (!cityId) return "自治体不明";
    return state.cityNameMap.get(cityId) || cityId;
  }

  function formatSessionKey(sessionKey) {
    if (!sessionKey) return "会期未確認";
    const m = /^(\d{4})-(\d{2})$/.exec(String(sessionKey));
    if (m) {
      return m[1] + "年" + Number(m[2]) + "月定例会";
    }
    return String(sessionKey);
  }

  function formatMeetingDate(dateStr) {
    if (!dateStr) return "会議日未確認";
    return String(dateStr);
  }

  function formatCompactDate(dateStr, baseYear) {
    if (!dateStr) return "未確認";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr));
    if (!m) return String(dateStr);
    if (baseYear && m[1] === baseYear) {
      return Number(m[2]) + "/" + Number(m[3]);
    }
    return m[1] + "/" + Number(m[2]) + "/" + Number(m[3]);
  }

  function formatPercent(part, total) {
    if (!total) return "0.0%";
    return ((part / total) * 100).toFixed(1) + "%";
  }

  function isOrderedProposal(p) {
    return Boolean(p && (p.isAlreadyOrdered === true || p.aiState === "ordered_follow"));
  }

  function isWithdrawnCouncil(item) {
    return Boolean(item && item.closed === "withdrawn");
  }

  function getEffectiveCouncilStatus(item) {
    if (isWithdrawnCouncil(item)) return "withdrawn";
    return item && item.status ? item.status : "unknown";
  }

  function getCouncilStatusPriority(item) {
    const eff = getEffectiveCouncilStatus(item);
    if (eff === "confirmed") return 0;
    if (eff === "provisional") return 1;
    if (eff === "unknown") return 2;
    if (eff === "withdrawn") return 3;
    return 4;
  }

  function compareCouncilByDateDesc(a, b) {
    const ska = String((a && a.sessionKey) || "");
    const skb = String((b && b.sessionKey) || "");
    if (ska !== skb) {
      if (ska && skb) return skb.localeCompare(ska);
      return ska ? -1 : 1;
    }
    const da = String((a && a.meetingDate) || "");
    const db = String((b && b.meetingDate) || "");
    if (da !== db) {
      if (da && db) return db.localeCompare(da);
      return da ? -1 : 1;
    }
    return String((a && a.id) || "").localeCompare(String((b && b.id) || ""));
  }

  function sortCouncilByDateDesc(items) {
    return items.slice().sort(compareCouncilByDateDesc);
  }

  function sortCouncilItems(items, sortMode) {
    const mode = sortMode === "newest" ? "newest" : COUNCIL_SORT_DEFAULT;
    return items.slice().sort(function (a, b) {
      if (mode === "newest") {
        const byDate = compareCouncilByDateDesc(a, b);
        if (byDate !== 0) return byDate;
        return getCouncilStatusPriority(a) - getCouncilStatusPriority(b);
      }
      const pDiff = getCouncilStatusPriority(a) - getCouncilStatusPriority(b);
      if (pDiff !== 0) return pDiff;
      return compareCouncilByDateDesc(a, b);
    });
  }

  function getLatestConfirmedSessionKey(cityId) {
    const items = (state.data.councilIndex && state.data.councilIndex.items) || [];
    let best = "";
    items.forEach(function (it) {
      if (cityId && it.cityId !== cityId) return;
      if (getEffectiveCouncilStatus(it) !== "confirmed") return;
      if (it.sessionKey && it.sessionKey > best) {
        best = it.sessionKey;
      }
    });
    if (!best && cityId) {
      return getLatestConfirmedSessionKey("");
    }
    return best;
  }

  function parseOpenDateSortKey(val) {
    if (typeof val !== "string") return "";
    const trimmed = val.trim();
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(trimmed);
    if (!m) return "";
    return m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0");
  }

  function sortBidsByOpenDateDesc(items) {
    return items.slice().sort(function (a, b) {
      const da = parseOpenDateSortKey(a && a.openDate);
      const db = parseOpenDateSortKey(b && b.openDate);
      if (da && db) {
        if (da !== db) return db.localeCompare(da);
      } else if (da) {
        return -1;
      } else if (db) {
        return 1;
      }
      return String((a && (a.recordKey || a.controlNo || a.title)) || "")
        .localeCompare(String((b && (b.recordKey || b.controlNo || b.title)) || ""));
    });
  }

  function normalizeDecisionId(val) {
    if (!val) return "";
    const byId = DECISION_OPTIONS.find(function (d) { return d.id === val; });
    if (byId) return byId.id;
    const byLabel = DECISION_OPTIONS.find(function (d) { return d.label === val; });
    if (byLabel) return byLabel.id;
    return "";
  }

  function getDecisionLabel(val) {
    const norm = normalizeDecisionId(val);
    const found = DECISION_OPTIONS.find(function (d) { return d.id === norm; });
    return found ? found.label : "";
  }

  function formatProgressDisplay(progressBucket, progress) {
    const bucket = progressBucket || "";
    const detail = progress || "";
    if (bucket === "検討") {
      const base = detail && detail !== bucket ? detail + "（検討：実施決定ではない）" : "検討（実施決定ではない）";
      return base;
    }
    if (detail && bucket && detail !== bucket && detail.indexOf(bucket) === -1) {
      return bucket + " / " + detail;
    }
    return detail || bucket || "未確認";
  }

  function formatBidAmount(amount) {
    if (amount === null || amount === undefined || amount === "") {
      return "金額未確認";
    }
    if (typeof amount === "string") {
      return amount;
    }
    if (typeof amount === "number") {
      if (Number.isNaN(amount)) return "金額未確認";
      if (amount === 0) return "金額未確認（データ値: 0）";
      return amount.toLocaleString("ja-JP");
    }
    return String(amount);
  }

  function formatContractStatus(status) {
    const key = status || "UNKNOWN";
    const labels = APP_META.contractStatusLabels || {};
    return Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : String(status);
  }

  function formatAmountBasis(basis) {
    const labels = APP_META.amountBasisLabels || {};
    return (basis && Object.prototype.hasOwnProperty.call(labels, basis))
      ? labels[basis]
      : (APP_META.amountBasisFallback || "金額形態未確認");
  }

  function formatExceptionStatus(status) {
    const key = status || "UNKNOWN";
    const labels = APP_META.exceptionStatusLabels || {};
    return Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : String(status);
  }

  function formatBidChannel(channel) {
    const labels = APP_META.bidChannelLabels || {};
    return (channel && Object.prototype.hasOwnProperty.call(labels, channel))
      ? labels[channel]
      : (channel || "");
  }

  function formatBidExceptionMetaText(ex) {
    if (!ex || typeof ex !== "object") return "";
    const parts = [formatExceptionStatus(ex.status)];
    if (ex.channel) parts.push("系統: " + formatBidChannel(ex.channel));
    if (ex.periodStart && ex.periodEnd) parts.push("期間: " + ex.periodStart + "〜" + ex.periodEnd);
    if (ex.checkedAt) parts.push("確認日: " + ex.checkedAt);
    return parts.join("／");
  }

  function buildBudgetItemPdfUrl(it) {
    if (!it) return "";
    const safe = safeHttpUrl(it.sourceUrl);
    if (!safe) return "";
    if (typeof it.pdfPage === "number" && it.pdfPage >= 1 && safe.indexOf("#page=") === -1) {
      return safe + "#page=" + String(it.pdfPage);
    }
    return safe;
  }

  function renderBudgetSourcesAndItemsHtml(budget, filterProposalId) {
    if (!budget) return "";
    let out = "";
    const allSources = Array.isArray(budget.sources) ? budget.sources : [];
    const displaySources = filterProposalId
      ? []
      : allSources.filter(function (s) { return s && safeHttpUrl(s.url) && s.url !== budget.officialUrl; });
    if (displaySources.length > 0) {
      out += '<div class="mt-8"><p class="kv-label">公式予算資料PDF・関連ページ</p><ul class="bullet-list">' +
        displaySources.map(function (s) {
          return '<li>' + renderExternalLink(s.url, s.title || s.label || s.url, "", "budgets") + '</li>';
        }).join("") +
      '</ul></div>';
    }
    const rawItems = Array.isArray(budget.items) ? budget.items : [];
    const archives = Array.isArray(budget.archives) ? budget.archives : [];
    const matchedEntries = [];
    rawItems.forEach(function (it) {
      if (!it || typeof it !== "object") return;
      if (!filterProposalId || (Array.isArray(it.proposalIds) && it.proposalIds.indexOf(filterProposalId) !== -1)) {
        matchedEntries.push({ fy: "", item: it });
      }
    });
    if (filterProposalId) {
      archives.forEach(function (arch) {
        if (!arch || typeof arch !== "object") return;
        const aFy = arch.fiscalYear || "過年度";
        (Array.isArray(arch.items) ? arch.items : []).forEach(function (it) {
          if (it && Array.isArray(it.proposalIds) && it.proposalIds.indexOf(filterProposalId) !== -1) {
            matchedEntries.push({ fy: aFy, item: it });
          }
        });
      });
    }
    if (matchedEntries.length > 0) {
      out += '<div class="mt-8"><p class="kv-label">' + (filterProposalId ? '関連する予算事業明細' : '主要事業明細') + '（' + escapeHtml(String(matchedEntries.length)) + '件）</p><ul class="bullet-list">' +
        matchedEntries.map(function (entry) {
          const it = entry.item;
          const itemUrl = buildBudgetItemPdfUrl(it);
          const pageLabel = it.pdfPage ? (" (p." + escapeHtml(String(it.pdfPage)) + ")") : "";
          const linkHtml = itemUrl ? (" " + renderExternalLink(itemUrl, (it.sourceLabel || "原典PDF") + pageLabel, "", "budgets")) : "";
          const fyBadge = entry.fy ? ('<span class="tag">FY' + escapeHtml(String(entry.fy)) + 'アーカイブ</span> ') : "";
          return '<li>' + fyBadge + '<strong>' + escapeHtml(it.name || "事業名未記載") + '</strong>：' + escapeHtml(it.amount || "金額未確認") + linkHtml + '</li>';
        }).join("") +
      '</ul></div>';
    }
    if (!filterProposalId && archives.length > 0) {
      out += '<details class="disclosure mt-8" data-budget-archives="1">' +
        '<summary>過年度予算アーカイブ（' + escapeHtml(String(archives.length)) + '年度分）</summary>' +
        '<div class="disclosure-body">' +
        archives.map(function (arch) {
          if (!arch || typeof arch !== "object") return "";
          const archItems = Array.isArray(arch.items) ? arch.items : [];
          return '<div class="evidence-item mt-8">' +
            '<div class="badge-row">' +
              '<span class="tag">FY' + escapeHtml(String(arch.fiscalYear || "過年度")) + '</span>' +
              renderBudgetStatusBadge(arch.status) +
              (arch.budgetType ? '<span class="tag">' + escapeHtml(arch.budgetType) + '</span>' : "") +
            '</div>' +
            '<p class="evidence-item-title">' + escapeHtml(arch.title || "予算概要未記載") + '</p>' +
            '<p class="evidence-item-meta">金額記載: <strong>' + escapeHtml(arch.amount || "未確認") + '</strong></p>' +
            (safeHttpUrl(arch.officialUrl)
              ? '<div class="mt-4">' + renderExternalLink(arch.officialUrl, "公式予算ページ", "", "budgets", arch) + '</div>'
              : "") +
            (archItems.length > 0
              ? '<ul class="bullet-list mt-4">' + archItems.map(function (it) {
                  const itemUrl = buildBudgetItemPdfUrl(it);
                  const pageLabel = it.pdfPage ? (" (p." + escapeHtml(String(it.pdfPage)) + ")") : "";
                  const linkHtml = itemUrl ? (" " + renderExternalLink(itemUrl, (it.sourceLabel || "原典PDF") + pageLabel, "", "budgets")) : "";
                  return '<li><strong>' + escapeHtml(it.name || "事業名未記載") + '</strong>：' + escapeHtml(it.amount || "金額未確認") + linkHtml + '</li>';
                }).join("") + '</ul>'
              : "") +
          '</div>';
        }).join("") +
        '</div>' +
      '</details>';
    }
    return out;
  }

  function renderCouncilStatusBadge(status) {
    const meta = COUNCIL_STATUS_META[status] || {
      label: status || "不明",
      cls: "badge-unknown"
    };
    return '<span class="badge ' + escapeHtml(meta.cls) + '">' + escapeHtml(meta.label) + '</span>';
  }

  function renderPolicyStatusBadge(status) {
    const meta = POLICY_STATUS_META[status] || {
      label: "施政方針: " + (status || "未確認"),
      cls: "badge-unknown"
    };
    return '<span class="badge ' + escapeHtml(meta.cls) + '">' + escapeHtml(meta.label) + '</span>';
  }

  function renderBudgetStatusBadge(status) {
    const meta = BUDGET_STATUS_META[status] || {
      label: "予算: " + (status || "未確認"),
      cls: "badge-unknown"
    };
    return '<span class="badge ' + escapeHtml(meta.cls) + '">' + escapeHtml(meta.label) + '</span>';
  }

  function renderProposalStateBadge(proposal) {
    if (isOrderedProposal(proposal)) {
      const m = PROPOSAL_STATE_META.ordered_follow;
      return '<span class="badge ' + escapeHtml(m.cls) + '">' + escapeHtml(m.label) + '</span>';
    }
    const meta = PROPOSAL_STATE_META[proposal.aiState] || {
      label: proposal.aiState || "区分未確認",
      cls: "badge-unknown"
    };
    return '<span class="badge ' + escapeHtml(meta.cls) + '">' + escapeHtml(meta.label) + '</span>';
  }

  function renderConfidenceBadge(confidence) {
    const level = confidence && typeof confidence === "object" ? confidence.level : "";
    const meta = CONFIDENCE_META[level];
    if (!meta) {
      return '<span class="badge badge-conf-low">確度: 未確認</span>';
    }
    return '<span class="badge ' + escapeHtml(meta.cls) + '" data-confidence-badge="' + escapeHtml(level) + '">' + escapeHtml(meta.label) + '</span>';
  }

  function renderProposalSummary30Html(p, variant) {
    if (!p) return "";
    const summaryText = typeof p.summary30 === "string" ? p.summary30.trim() : "";
    const conf = p.confidence && typeof p.confidence === "object" ? p.confidence : null;
    const confLevel = conf && conf.level ? String(conf.level) : "";
    const confReason = conf && conf.reason ? String(conf.reason).trim() : "";
    const lastVerified = typeof p.lastVerifiedAt === "string" ? p.lastVerifiedAt.trim() : "";
    const freshness = getProposalFreshness(p);
    if (!summaryText && !confLevel && !lastVerified) return "";

    let freshnessBadges = "";
    if (freshness.hasOrderedRisk) {
      freshnessBadges += '<span class="badge badge-urgent">既発注化要注意</span>';
    }
    if (freshness.staleLayers.length > 0) {
      freshnessBadges += '<span class="badge badge-warn">要再確認: ' + escapeHtml(freshness.staleLayers.join("・")) + '</span>';
    } else if (freshness.openReviewItems.length > 0 && !freshness.hasOrderedRisk) {
      freshnessBadges += '<span class="badge badge-warn">見直し待ち ' + escapeHtml(String(freshness.openReviewItems.length)) + '件</span>';
    }

    const mode = variant === "modal" ? "modal" : "card";
    return '<div class="proposal-summary30 proposal-summary30-' + mode + '"' +
      ' data-proposal-summary30="' + mode + '"' +
      ' data-confidence-level="' + escapeHtml(confLevel) + '"' +
      ' data-last-verified-at="' + escapeHtml(lastVerified) + '">' +
      '<div class="proposal-summary30-head">' +
        '<span class="proposal-summary30-label">30秒サマリ</span>' +
        renderConfidenceBadge(conf) +
        (lastVerified ? '<span class="proposal-summary30-date">最終確認: ' + escapeHtml(lastVerified) + '</span>' : "") +
        freshnessBadges +
      '</div>' +
      (summaryText ? '<p class="proposal-summary30-text">' + escapeHtml(summaryText) + '</p>' : "") +
      (confReason ? '<p class="proposal-summary30-reason"><strong>確度の理由:</strong> ' + escapeHtml(confReason) + '</p>' : "") +
    '</div>';
  }

  function showToast(msg, options) {
    const el = document.getElementById("app-toast");
    if (!el) return;
    const opts = options || {};
    if (state.toastTimer) window.clearTimeout(state.toastTimer);

    if (opts.undoLabel && typeof opts.onUndo === "function") {
      el.innerHTML =
        '<span>' + escapeHtml(msg) + '</span>' +
        '<button type="button" class="toast-undo-btn" id="btn-toast-undo">' + escapeHtml(opts.undoLabel) + '</button>';
      const undoBtn = document.getElementById("btn-toast-undo");
      if (undoBtn) {
        undoBtn.addEventListener("click", function () {
          if (state.toastTimer) window.clearTimeout(state.toastTimer);
          el.classList.add("hidden");
          opts.onUndo();
        });
      }
    } else {
      el.textContent = msg;
    }

    el.classList.remove("hidden");
    const duration = typeof opts.duration === "number" ? opts.duration : (opts.undoLabel ? 6500 : 2800);
    state.toastTimer = window.setTimeout(function () {
      el.classList.add("hidden");
    }, duration);
  }

  function updateHeaderHeightVar() {
    const header = document.querySelector(".app-header");
    if (header) {
      document.documentElement.style.setProperty("--header-h", header.offsetHeight + "px");
    }
  }

  function copyToClipboard(text, successMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        showToast(successMsg);
      }).catch(function () {
        fallbackCopy(text, successMsg);
      });
    } else {
      fallbackCopy(text, successMsg);
    }
  }

  function fallbackCopy(text, successMsg) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    if (typeof ta.setSelectionRange === "function") {
      try {
        ta.setSelectionRange(0, ta.value.length);
      } catch (e) {
        // ignore selection range errors
      }
    }
    try {
      document.execCommand("copy");
      showToast(successMsg);
    } catch (e) {
      showToast("コピーに失敗しました");
    } finally {
      document.body.removeChild(ta);
    }
  }

  function triggerDownload(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType || "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ==========================================================================
     5. Data Fetching (Initial 6 Files + Lazy City Council Details)
     ========================================================================== */
  async function fetchJsonStrict(path, opts) {
    const fetchOpts = { cache: (opts && opts.forceReload) ? "reload" : "no-cache" };
    const res = await fetch(path, fetchOpts);
    if (!res.ok) {
      throw new Error("HTTP " + res.status + " " + (res.statusText || ""));
    }
    return await res.json();
  }

  function normalizeCheckQuestions(prop) {
    const raw = prop && Array.isArray(prop.checkQuestions) ? prop.checkQuestions : [];
    const pid = prop && typeof prop.id === "string" && prop.id ? prop.id : "proposal";
    const out = [];
    raw.forEach(function (q, idx) {
      if (q && typeof q === "object") {
        const text = typeof q.text === "string" ? q.text : "";
        if (!text.trim()) return;
        const id = typeof q.id === "string" && q.id.trim()
          ? q.id.trim()
          : pid + "_q" + String(idx + 1).padStart(2, "0");
        out.push({ id: id, text: text });
      } else if (typeof q === "string" && q.trim()) {
        out.push({ id: pid + "_q" + String(idx + 1).padStart(2, "0"), text: q });
      }
    });
    return out;
  }

  function migrateCheckedArrayForProposal(prop, checkedArr) {
    if (!Array.isArray(checkedArr)) {
      return { checked: [], changed: false };
    }
    const questions = prop ? normalizeCheckQuestions(prop) : null;
    const seen = new Set();
    const out = [];
    let changed = false;

    checkedArr.forEach(function (entry) {
      let resolved = null;
      const isLegacyNumeric =
        (typeof entry === "number" && Number.isInteger(entry) && entry >= 0) ||
        (typeof entry === "string" && /^\d+$/.test(entry.trim()));

      if (isLegacyNumeric) {
        const idx = typeof entry === "number" ? entry : Number(entry.trim());
        if (questions) {
          changed = true;
          if (idx >= 0 && idx < questions.length) {
            resolved = questions[idx].id;
          } else {
            return;
          }
        } else {
          // Unknown proposal: keep entry intact without destroying data
          resolved = entry;
        }
      } else if (typeof entry === "string" && entry.trim()) {
        resolved = entry.trim();
        if (resolved !== entry) changed = true;
      } else {
        changed = true;
        return;
      }

      const dedupeKey = typeof resolved === "string" ? "s:" + resolved : "n:" + String(resolved);
      if (seen.has(dedupeKey)) {
        changed = true;
        return;
      }
      seen.add(dedupeKey);
      out.push(resolved);
    });

    if (out.length !== checkedArr.length) changed = true;
    return { checked: out, changed: changed };
  }

  function migrateAllNotesCheckedToStableIds() {
    const items = (state.data.proposals && Array.isArray(state.data.proposals.items))
      ? state.data.proposals.items
      : [];
    if (items.length === 0) return false;
    const propMap = new Map();
    items.forEach(function (p) {
      if (p && p.id) propMap.set(p.id, p);
    });

    let anyChanged = false;
    Object.keys(state.notes || {}).forEach(function (pid) {
      const note = state.notes[pid];
      if (!note || typeof note !== "object" || !Array.isArray(note.checked)) return;
      const prop = propMap.get(pid) || null;
      const res = migrateCheckedArrayForProposal(prop, note.checked);
      if (res.changed) {
        note.checked = res.checked;
        anyChanged = true;
      }
    });

    if (anyChanged) {
      saveJsonStorage(STORAGE_KEYS.notes, state.notes);
    }
    return anyChanged;
  }

  async function loadInitialLayers(onlyFailed, opts) {
    const loadingEl = document.getElementById("loading-indicator");
    const forceReload = Boolean(opts && opts.forceReload);
    if (!state.initialLoaded && loadingEl) {
      loadingEl.classList.remove("hidden");
    }

    const targets = onlyFailed
      ? LAYER_SPECS.filter(function (spec) { return Boolean(state.loadErrors[spec.key]); })
      : LAYER_SPECS;

    const results = await Promise.allSettled(
      targets.map(function (spec) {
        return fetchJsonStrict(spec.path, { forceReload: forceReload }).then(function (json) {
          return { spec: spec, json: json };
        });
      })
    );

    results.forEach(function (res, i) {
      const spec = targets[i];
      if (res.status === "fulfilled") {
        state.data[spec.key] = res.value.json;
        delete state.loadErrors[spec.key];
      } else {
        state.loadErrors[spec.key] = {
          label: spec.label,
          path: spec.path,
          message: res.reason && res.reason.message ? res.reason.message : "読み込み失敗"
        };
      }
    });

    if (state.data.councilIndex && Array.isArray(state.data.councilIndex.cities)) {
      state.data.councilIndex.cities.forEach(function (c) {
        if (c && c.cityId && c.name) {
          state.cityNameMap.set(c.cityId, c.name);
        }
      });
    }

    state.initialLoaded = true;
    if (loadingEl) loadingEl.classList.add("hidden");

    // Optional review queue JSON (used by Proposals freshness/orderedRisk badges; graceful degradation)
    if (!onlyFailed) {
      await Promise.allSettled([
        fetchJsonStrict(REVIEW_QUEUE_PATH, { forceReload: forceReload }).then(function (json) {
          if (json && typeof json === "object") state.data.reviewQueue = json;
        })
      ]);
    }

    migrateAllNotesCheckedToStableIds();
    rebuildSearchCaches();
    buildEvidenceBacklinks();
    populateStaticFilterOptions();
    renderHeaderMeta();
    renderGenerationMismatchBanner();
    renderLoadErrorBanner();
    syncRouteFromHash({ scrollMode: "keep" });
  }

  function detectDataGenerationMismatches() {
    const manifest = state.data.manifest;
    const mLayers = manifest && typeof manifest === "object" && manifest.layers && typeof manifest.layers === "object"
      ? manifest.layers
      : null;
    if (!mLayers) return [];

    const mismatches = [];
    LAYER_SPECS.forEach(function (spec) {
      if (!spec.manifestKey) return;
      const expected = mLayers[spec.manifestKey];
      const actual = state.data[spec.key];
      if (!expected || !actual || typeof actual !== "object") return;
      if (expected.updatedAt && actual.updatedAt && actual.updatedAt !== expected.updatedAt) {
        mismatches.push({
          key: spec.key,
          label: spec.label,
          field: "updatedAt",
          expected: expected.updatedAt,
          actual: actual.updatedAt
        });
      }
      const actualCount = Array.isArray(actual.items) ? actual.items.length : null;
      if (typeof expected.count === "number" && actualCount !== null && actualCount !== expected.count) {
        mismatches.push({
          key: spec.key,
          label: spec.label,
          field: "count",
          expected: expected.count,
          actual: actualCount
        });
      }
    });
    return mismatches;
  }

  function renderGenerationMismatchBanner() {
    const banner = document.getElementById("generation-mismatch-banner");
    if (!banner) return;
    const mismatches = detectDataGenerationMismatches();
    if (mismatches.length === 0 || state.generationBannerDismissed) {
      banner.classList.add("hidden");
      banner.innerHTML = "";
      return;
    }

    const listHtml = mismatches.map(function (m) {
      const fLabel = m.field === "count" ? "件数" : "更新日";
      return '<li><strong>' + escapeHtml(m.label) + '</strong>（' + fLabel + '）: manifest=' +
        escapeHtml(String(m.expected)) + ' / 読込済=' + escapeHtml(String(m.actual)) + '</li>';
    }).join("");

    banner.innerHTML =
      '<p class="alert-title">データ世代ズレを検知しました（古いキャッシュと新版が混在している可能性があります）</p>' +
      '<ul class="alert-list">' + listHtml + '</ul>' +
      '<div class="generation-banner-actions">' +
        '<button type="button" class="btn btn-primary" id="btn-reload-generation">最新データを再読込</button>' +
        '<button type="button" class="btn btn-secondary" id="btn-dismiss-generation">閉じる</button>' +
      '</div>';
    banner.classList.remove("hidden");

    const reloadBtn = document.getElementById("btn-reload-generation");
    if (reloadBtn) {
      reloadBtn.addEventListener("click", function () {
        state.councilDetails = {};
        state.bidDetails = {};
        state.generationBannerDismissed = false;
        loadInitialLayers(false, { forceReload: true });
      });
    }
    const dismissBtn = document.getElementById("btn-dismiss-generation");
    if (dismissBtn) {
      dismissBtn.addEventListener("click", function () {
        state.generationBannerDismissed = true;
        banner.classList.add("hidden");
      });
    }
  }

  function renderLoadErrorBanner() {
    const banner = document.getElementById("load-error-banner");
    if (!banner) return;
    const keys = Object.keys(state.loadErrors);
    if (keys.length === 0) {
      banner.classList.add("hidden");
      banner.innerHTML = "";
      return;
    }

    const isFileProtocol = window.location.protocol === "file:";
    const listHtml = keys.map(function (k) {
      const err = state.loadErrors[k];
      return '<li><strong>' + escapeHtml(err.label) + '</strong> (<code>' + escapeHtml(err.path) + '</code>): ' + escapeHtml(err.message) + '</li>';
    }).join("");

    const fileGuide = isFileProtocol
      ? '<p class="mb-8"><strong>file:// で開かれています：</strong>ブラウザのセキュリティ制約により <code>file://</code> では <code>fetch</code> が失敗します。リポジトリ直下で <code>python3 -m http.server 8000</code> 等のローカルHTTPサーバーを起動し、<code>http://localhost:8000/</code> で開いてください。</p>'
      : '<p class="mb-8">※ ローカルファイル（<code>file://</code>）から直接開いている場合は <code>fetch</code> が失敗します。<code>python3 -m http.server 8000</code> などのHTTPサーバー経由で開いてください。</p>';

    banner.innerHTML =
      '<p class="alert-title">一部の公開データを読み込めませんでした（読込済みの画面はそのまま利用できます）</p>' +
      '<ul class="alert-list">' + listHtml + '</ul>' +
      fileGuide +
      '<button type="button" class="btn btn-secondary" id="btn-retry-layers">失敗したデータを再試行</button>';
    banner.classList.remove("hidden");

    const retryBtn = document.getElementById("btn-retry-layers");
    if (retryBtn) {
      retryBtn.addEventListener("click", function () {
        loadInitialLayers(true);
      });
    }
  }

  function getOfflineCacheMeta() {
    const meta = state.settings && state.settings.offlineCache;
    if (!meta || typeof meta !== "object") {
      return { cities: [], savedAt: "" };
    }
    const cities = Array.isArray(meta.cities)
      ? meta.cities.filter(function (cid) { return CITY_ID_SET.has(cid); })
      : [];
    return {
      cities: Array.from(new Set(cities)),
      savedAt: typeof meta.savedAt === "string" ? meta.savedAt : ""
    };
  }

  function saveOfflineCacheMeta(cities, savedAt) {
    if (!state.settings || typeof state.settings !== "object") state.settings = {};
    state.settings.offlineCache = {
      cities: Array.from(new Set(cities.filter(function (cid) { return CITY_ID_SET.has(cid); }))),
      savedAt: savedAt || new Date().toISOString()
    };
    saveJsonStorage(STORAGE_KEYS.settings, state.settings);
  }

  function formatShortMonthDayTime(isoStr) {
    if (!isoStr) return "";
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return "";
    return (d.getMonth() + 1) + "/" + d.getDate() + " " +
      String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function updateOfflineBanner() {
    const banner = document.getElementById("offline-banner");
    if (!banner) return;
    const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    banner.classList.toggle("hidden", !isOffline);
    updateHeaderHeightVar();
  }

  function getOfflineSaveSizeInfo() {
    const oc = state.data.manifest && state.data.manifest.offlineCache;
    if (!oc || typeof oc !== "object") {
      return { saveMbText: "", totalMbText: "" };
    }
    const saveBytes = Number(oc.offlineSaveBytes);
    const totalBytes = Number(oc.totalDataBytes);
    const fmt = function (bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return "";
      return (bytes / 1048576).toFixed(1);
    };
    return {
      saveMbText: fmt(saveBytes),
      totalMbText: fmt(totalBytes)
    };
  }

  function renderOfflineSaveUi() {
    const total = CITY_ORDER.length;
    const meta = getOfflineCacheMeta();
    const savedCount = meta.cities.length;
    const isAllSaved = savedCount >= total && total > 0;
    const timeText = formatShortMonthDayTime(meta.savedAt);
    const sizeInfo = getOfflineSaveSizeInfo();
    const sizeSuffix = sizeInfo.saveMbText ? "（約" + sizeInfo.saveMbText + "MB）" : "";
    const totalNote = sizeInfo.totalMbText ? "（全データ計 約" + sizeInfo.totalMbText + "MB）" : "";
    const btnLabel = state.offlineSaveInProgress
      ? "オフライン保存中..."
      : "全" + total + "自治体をオフライン保存" + sizeSuffix;

    document.querySelectorAll("[data-offline-save-all]").forEach(function (btn) {
      btn.disabled = state.offlineSaveInProgress;
      btn.textContent = btnLabel;
    });

    const maintBadge = document.getElementById("maint-offline-badge");
    const maintStatus = document.getElementById("maint-offline-status");
    if (maintBadge) {
      maintBadge.textContent = isAllSaved
        ? "保存済み (" + savedCount + "/" + total + ")"
        : (savedCount > 0 ? "一部保存 (" + savedCount + "/" + total + ")" : "未保存");
      maintBadge.className = "meta-pill " + (isAllSaved ? "meta-pill-ok" : "");
    }
    if (maintStatus) {
      if (isAllSaved) {
        maintStatus.textContent = "全" + total + "自治体の議会詳細・入札詳細を保存済みです（最終保存: " + (timeText || "記録済") + "）" + totalNote + "。圏外でも答弁者・出典URLを確認できます。";
      } else if (savedCount > 0) {
        maintStatus.textContent = savedCount + "/" + total + "自治体を保存済みです。下のボタンで全" + total + "自治体を端末キャッシュへ保存できます" + totalNote + "。";
      } else {
        maintStatus.textContent = "出発前に全" + total + "自治体の議会詳細・入札詳細（答弁者・応札者・出典URL）を端末キャッシュへ保存できます" + totalNote + "。";
      }
    }
  }

  function runWithConcurrency(taskFns, limit) {
    const maxPar = Math.max(1, Number(limit) || 1);
    const results = new Array(taskFns.length);
    let nextIdx = 0;

    function worker() {
      if (nextIdx >= taskFns.length) return Promise.resolve();
      const current = nextIdx;
      nextIdx += 1;
      return Promise.resolve()
        .then(function () { return taskFns[current](); })
        .then(
          function (val) { results[current] = val; },
          function (err) { results[current] = { cityId: null, ok: false, error: err }; }
        )
        .then(worker);
    }

    const workers = [];
    const workerCount = Math.min(maxPar, taskFns.length);
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(worker());
    }
    return Promise.all(workers).then(function () { return results; });
  }

  function getBidVerificationMeta(status) {
    const entry = status && BID_VERIFICATION_STATUS_META[status];
    if (entry && entry.label) return entry;
    return { label: status || "照合状況未確認", cls: "badge-unknown" };
  }

  async function saveAllCitiesOffline() {
    if (state.offlineSaveInProgress) return;
    const total = CITY_ORDER.length;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      const meta = getOfflineCacheMeta();
      showToast("オフラインのため新規保存できません（現在 " + meta.cities.length + "/" + total + "自治体保存済）");
      return;
    }

    state.offlineSaveInProgress = true;
    renderOfflineSaveUi();

    try {
      // Ensure failed initial layers are fetched too
      if (Object.keys(state.loadErrors).length > 0) {
        await loadInitialLayers(true);
      }

      const taskFns = CITY_ORDER.map(function (c) {
        return function () {
          return Promise.all([
            loadCityCouncilDetail(c.cityId, true),
            loadCityBidDetail(c.cityId, true)
          ]).then(function (pair) {
            return {
              cityId: c.cityId,
              ok: Boolean(pair[0] && pair[0].status === "loaded" && pair[1] && pair[1].status === "loaded")
            };
          });
        };
      }).concat([
        function () {
          return loadProductKeywords(true).then(function () {
            return { cityId: null, ok: false };
          });
        },
        function () {
          return loadCollectionLedger(true).then(function () {
            return { cityId: null, ok: false };
          });
        },
        function () {
          return fetchJsonStrict(REVIEW_QUEUE_PATH).then(function (json) {
            if (json && typeof json === "object") state.data.reviewQueue = json;
            return { cityId: null, ok: false };
          }).catch(function () { return { cityId: null, ok: false }; });
        }
      ]);

      const results = await runWithConcurrency(taskFns, OFFLINE_SAVE_CONCURRENCY);

      const prevMeta = getOfflineCacheMeta();
      const savedSet = new Set(prevMeta.cities);
      let okCount = 0;
      results.forEach(function (r) {
        if (r.cityId && r.ok) {
          savedSet.add(r.cityId);
          okCount += 1;
        }
      });

      const savedList = Array.from(savedSet);
      saveOfflineCacheMeta(savedList, new Date().toISOString());

      if (okCount === total) {
        showToast("全" + total + "自治体をオフライン保存しました");
      } else if (okCount > 0) {
        showToast(okCount + "/" + total + "自治体を保存しました（一部取得失敗）");
      } else {
        showToast("オフライン保存に失敗しました。通信状況を確認してください");
      }
      if (state.route.view === "maintenance") {
        renderMaintenanceSpecificity();
      }
    } finally {
      state.offlineSaveInProgress = false;
      renderOfflineSaveUi();
    }
  }

  async function loadCollectionLedger(forceRetry) {
    const ld = state.ledgerLoad;
    if (!forceRetry) {
      if (state.data.ledger || ld.status === "loaded") return state.data.ledger;
      if (ld.status === "loading" && ld.promise) return ld.promise;
    }
    ld.status = "loading";
    const fetchPromise = (async function () {
      try {
        const json = await fetchJsonStrict(COLLECTION_LEDGER_PATH);
        if (json && typeof json === "object") {
          state.data.ledger = json;
          ld.status = "loaded";
        } else {
          ld.status = "error";
        }
      } catch (e) {
        ld.status = "error";
      } finally {
        ld.promise = null;
        if (state.route.view === "maintenance") {
          renderMaintenancePatrolSummary();
        } else if (state.route.view === "activity") {
          renderActivity();
        }
      }
      return state.data.ledger;
    })();
    ld.promise = fetchPromise;
    return fetchPromise;
  }

  async function loadProductKeywords(forceRetry) {
    const pk = state.productKeywords;
    if (!forceRetry) {
      if (pk.status === "loaded") return pk;
      if (pk.status === "loading" && pk.promise) return pk.promise;
    }

    pk.status = "loading";
    pk.error = "";
    renderProductKeywordsSection();

    const fetchPromise = (async function () {
      try {
        const json = await fetchJsonStrict(PRODUCT_KEYWORDS_PATH);
        if (!json || !Array.isArray(json.items)) {
          throw new Error("商材キーワード台帳のデータ形式が不正です");
        }
        pk.status = "loaded";
        pk.data = json;
        pk.error = "";
      } catch (err) {
        pk.status = "error";
        pk.data = null;
        pk.error = err && err.message ? err.message : "読み込み失敗";
      } finally {
        pk.promise = null;
        renderProductKeywordsSection();
      }
      return pk;
    })();

    pk.promise = fetchPromise;
    return fetchPromise;
  }

  async function loadCityCouncilDetail(cityId, forceRetry) {
    if (!CITY_ID_SET.has(cityId)) {
      return { status: "error", data: null, map: new Map(), error: "不明な自治体IDです" };
    }
    const existing = state.councilDetails[cityId];
    if (existing && !forceRetry) {
      if (existing.status === "loaded") return existing;
      if (existing.status === "loading" && existing.promise) return existing.promise;
    }

    const entry = { status: "loading", data: null, map: new Map(), error: "", promise: null };
    state.councilDetails[cityId] = entry;
    const path = "data/council/" + encodeURIComponent(cityId) + ".json";

    entry.promise = (async function () {
      try {
        const json = await fetchJsonStrict(path);
        const indexById = new Map();
        const idxItems = (state.data.councilIndex && state.data.councilIndex.items) || [];
        idxItems.forEach(function (idxIt) {
          if (idxIt && idxIt.id) indexById.set(idxIt.id, idxIt);
        });
        const map = new Map();
        const mergedItems = [];
        (json.items || []).forEach(function (rawIt) {
          if (!rawIt || !rawIt.id) return;
          const base = indexById.get(rawIt.id);
          const merged = base ? Object.assign({}, base, rawIt) : rawIt;
          map.set(merged.id, merged);
          mergedItems.push(merged);
        });
        entry.status = "loaded";
        entry.data = Object.assign({}, json, { items: mergedItems });
        entry.map = map;
        entry.error = "";

        // Track individually cached city too
        const meta = getOfflineCacheMeta();
        if (meta.cities.indexOf(cityId) === -1) {
          meta.cities.push(cityId);
          saveOfflineCacheMeta(meta.cities, meta.savedAt || new Date().toISOString());
          renderOfflineSaveUi();
        }
      } catch (e) {
        entry.status = "error";
        entry.error = e && e.message ? e.message : "詳細データの取得に失敗しました";
      } finally {
        entry.promise = null;
      }
      return entry;
    })();

    return entry.promise;
  }

  function expandBidDetailItem(rawIt, templates) {
    if (!rawIt || typeof rawIt !== "object") return {};
    const tpl = (templates && typeof templates === "object") ? templates : {};
    const vnMap = (tpl.verificationNotes && typeof tpl.verificationNotes === "object") ? tpl.verificationNotes : {};
    const dlrMap = (tpl.directLinkReasons && typeof tpl.directLinkReasons === "object") ? tpl.directLinkReasons : {};
    const srcMap = (tpl.sources && typeof tpl.sources === "object") ? tpl.sources : {};
    const out = {};
    Object.keys(rawIt).forEach(function (k) {
      const v = rawIt[k];
      if (k === "verificationNoteRef") {
        if (Object.prototype.hasOwnProperty.call(vnMap, v)) out.verificationNote = vnMap[v];
      } else if (k === "directLinkReasonRef") {
        if (Object.prototype.hasOwnProperty.call(dlrMap, v)) out.directLinkReason = dlrMap[v];
      } else if (k === "sourceRefs") {
        if (Array.isArray(v)) {
          out.sources = v.map(function (entry) {
            if (typeof entry === "string" && Object.prototype.hasOwnProperty.call(srcMap, entry)) {
              return Object.assign({}, srcMap[entry]);
            }
            return entry && typeof entry === "object" ? Object.assign({}, entry) : entry;
          }).filter(Boolean);
        }
      } else {
        out[k] = v;
      }
    });
    return out;
  }

  function getMergedBidRecord(baseBid) {
    if (!baseBid || typeof baseBid !== "object") return baseBid;
    const entry = state.bidDetails[baseBid.cityId];
    if (!entry || entry.status !== "loaded") return baseBid;
    const det = (baseBid.recordKey && entry.mapByRecordKey.get(baseBid.recordKey)) ||
      (baseBid.controlNo && entry.mapByControlNo.get(baseBid.controlNo)) || null;
    if (!det) return baseBid;
    return Object.assign({}, baseBid, det);
  }

  async function loadCityBidDetail(cityId, forceRetry) {
    if (!CITY_ID_SET.has(cityId)) {
      return { status: "error", data: null, mapByRecordKey: new Map(), mapByControlNo: new Map(), error: "不明な自治体IDです" };
    }
    const existing = state.bidDetails[cityId];
    if (existing && !forceRetry) {
      if (existing.status === "loaded") return existing;
      if (existing.status === "loading" && existing.promise) return existing.promise;
    }

    const entry = {
      status: "loading",
      data: null,
      mapByRecordKey: new Map(),
      mapByControlNo: new Map(),
      error: "",
      promise: null
    };
    state.bidDetails[cityId] = entry;
    const path = "data/bids/" + encodeURIComponent(cityId) + ".json";

    entry.promise = (async function () {
      try {
        const json = await fetchJsonStrict(path);
        const templates = json && json.templates ? json.templates : null;
        const mapByRecordKey = new Map();
        const mapByControlNo = new Map();
        (json.items || []).forEach(function (rawIt) {
          if (!rawIt || typeof rawIt !== "object") return;
          const expanded = expandBidDetailItem(rawIt, templates);
          if (expanded.recordKey) mapByRecordKey.set(expanded.recordKey, expanded);
          if (expanded.controlNo) mapByControlNo.set(expanded.controlNo, expanded);
        });
        entry.status = "loaded";
        entry.data = json;
        entry.mapByRecordKey = mapByRecordKey;
        entry.mapByControlNo = mapByControlNo;
        entry.error = "";
      } catch (e) {
        entry.status = "error";
        entry.error = e && e.message ? e.message : "入札詳細データの取得に失敗しました";
      } finally {
        entry.promise = null;
      }
      return entry;
    })();

    return entry.promise;
  }

  /* ==========================================================================
     6. Header & Static Filter Option Population
     ========================================================================== */
  function renderHeaderMeta() {
    const verEl = document.getElementById("header-version");
    const metaEl = document.getElementById("header-meta");
    const manifest = state.data.manifest;
    if (verEl) {
      verEl.textContent = manifest && manifest.version ? "v" + manifest.version : "v3";
    }
    if (metaEl) {
      if (manifest && manifest.generatedAt) {
        metaEl.textContent = "基準日: " + manifest.generatedAt;
      } else {
        metaEl.textContent = "公開データ読込状況を確認してください";
      }
    }
  }

  function buildCityOptionsHtml(includeAllLabel) {
    const opts = ['<option value="">' + escapeHtml(includeAllLabel || "すべての自治体") + '</option>'];
    CITY_ORDER.forEach(function (c) {
      opts.push('<option value="' + escapeHtml(c.cityId) + '">' + escapeHtml(getCityName(c.cityId)) + '</option>');
    });
    return opts.join("");
  }

  function populateStaticFilterOptions() {
    const cityOpts = buildCityOptionsHtml("すべての自治体");
    ["council-city", "prop-city", "bid-city", "activity-city"].forEach(function (id) {
      const sel = document.getElementById(id);
      if (sel) {
        const prev = sel.value;
        sel.innerHTML = cityOpts;
        sel.value = prev;
      }
    });

    const copilotCitySel = document.getElementById("copilot-export-city");
    if (copilotCitySel) {
      const prevCopilot = copilotCitySel.value;
      const totalProposals = ((state.data.proposals && state.data.proposals.items) || []).length;
      const allLabel = "全自治体（" + CITY_ORDER.length + "自治体・全" + totalProposals + "仮説）";
      copilotCitySel.innerHTML = buildCityOptionsHtml(allLabel);
      copilotCitySel.value = prevCopilot;
    }

    // Council sessions, fields, progressBuckets dynamically from index data
    const councilItems = (state.data.councilIndex && state.data.councilIndex.items) || [];
    const sessionSet = new Set();
    const fieldSet = new Set();
    const progressSet = new Set();

    councilItems.forEach(function (it) {
      if (it.sessionKey) sessionSet.add(it.sessionKey);
      if (Array.isArray(it.pascoFields)) {
        it.pascoFields.forEach(function (f) {
          if (f) fieldSet.add(f);
        });
      }
      if (it.progressBucket) progressSet.add(it.progressBucket);
    });

    const sessionSel = document.getElementById("council-session");
    if (sessionSel) {
      const prev = sessionSel.value;
      const sessions = Array.from(sessionSet).sort().reverse();
      sessionSel.innerHTML =
        '<option value="">すべての会期</option>' +
        sessions.map(function (sk) {
          return '<option value="' + escapeHtml(sk) + '">' + escapeHtml(formatSessionKey(sk)) + ' (' + escapeHtml(sk) + ')</option>';
        }).join("");
      sessionSel.value = prev;
    }

    const fieldSel = document.getElementById("council-field");
    if (fieldSel) {
      const prev = fieldSel.value;
      const fields = Array.from(fieldSet).sort();
      fieldSel.innerHTML =
        '<option value="">すべての分野</option>' +
        fields.map(function (f) {
          return '<option value="' + escapeHtml(f) + '">' + escapeHtml(f) + '</option>';
        }).join("");
      fieldSel.value = prev;
    }

    const progSel = document.getElementById("council-progress");
    if (progSel) {
      const prev = progSel.value;
      const progs = Array.from(progressSet).sort();
      progSel.innerHTML =
        '<option value="">すべての進捗</option>' +
        progs.map(function (p) {
          const label = p === "検討" ? "検討（実施決定ではない）" : p;
          return '<option value="' + escapeHtml(p) + '">' + escapeHtml(label) + '</option>';
        }).join("");
      progSel.value = prev;
    }

    // Bid categories dynamically from bids.json
    const bidItems = (state.data.bids && state.data.bids.items) || [];
    const catSet = new Set();
    bidItems.forEach(function (b) {
      if (b.category) catSet.add(b.category);
    });
    const bidCatSel = document.getElementById("bid-category");
    if (bidCatSel) {
      const prev = bidCatSel.value;
      const cats = Array.from(catSet).sort();
      bidCatSel.innerHTML =
        '<option value="">すべての区分</option>' +
        cats.map(function (c) {
          return '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '</option>';
        }).join("");
      bidCatSel.value = prev;
    }
  }

  /* ==========================================================================
     7. Hash Routing & Scroll Position Restoration
     ========================================================================== */
  function getNormalizedHash(rawHash) {
    const s = String(rawHash || "").trim();
    return s && s !== "#" ? s : "#home";
  }

  function recordCurrentScroll() {
    if (state.modal.open || state.nav.isRestoringScroll) return;
    const y = window.scrollY || window.pageYOffset || 0;
    if (state.nav.currentId) {
      state.nav.scrollByNavId[state.nav.currentId] = y;
    }
    if (state.nav.currentHash) {
      state.nav.scrollByRoute[state.nav.currentHash] = y;
    }
  }

  function initHistoryState() {
    if (window.history && "scrollRestoration" in window.history) {
      try {
        window.history.scrollRestoration = "manual";
      } catch (e) {
        // ignore
      }
    }
    const initialHash = getNormalizedHash(window.location.hash);
    state.nav.seq = 1;
    state.nav.currentId = 1;
    state.nav.currentHash = initialHash;
    if (window.history && window.history.replaceState) {
      try {
        window.history.replaceState({ navId: 1, hash: initialHash, modal: 0 }, "", window.location.hash || initialHash);
      } catch (e) {
        // ignore
      }
    }
  }

  function replaceCurrentHashState(hashStr) {
    const targetHash = getNormalizedHash(hashStr);
    state.nav.currentHash = targetHash;
    if (window.location.hash !== targetHash) {
      if (window.history && window.history.replaceState) {
        try {
          window.history.replaceState({ navId: state.nav.currentId, hash: targetHash, modal: 0 }, "", targetHash);
        } catch (e) {
          window.location.hash = targetHash;
        }
      } else {
        window.location.hash = targetHash;
      }
    }
  }

  function parseHash(rawHash) {
    const cleaned = String(rawHash || "").replace(/^#/, "");
    if (!cleaned) return { view: "home", cityId: "", params: {} };

    const qIdx = cleaned.indexOf("?");
    const pathPart = qIdx === -1 ? cleaned : cleaned.slice(0, qIdx);
    const queryPart = qIdx === -1 ? "" : cleaned.slice(qIdx + 1);
    const params = {};
    if (queryPart) {
      const sp = new URLSearchParams(queryPart);
      sp.forEach(function (v, k) {
        params[k] = v;
      });
    }

    if (pathPart === "home") return { view: "home", cityId: "", params: params };
    if (pathPart === "council") return { view: "council", cityId: "", params: params };
    if (pathPart === "proposals") return { view: "proposals", cityId: "", params: params };
    if (pathPart === "bids") return { view: "bids", cityId: "", params: params };
    if (pathPart === "maintenance") return { view: "maintenance", cityId: "", params: params };
    if (pathPart === "activity") return { view: "activity", cityId: "", params: params };
    if (pathPart.indexOf("city/") === 0) {
      const cid = decodeURIComponent(pathPart.slice(5));
      return { view: "city", cityId: cid, params: params };
    }
    return { view: "home", cityId: "", params: {} };
  }

  function buildHash(view, params, cityId) {
    let base = "#" + view;
    if (view === "city" && cityId) {
      base = "#city/" + encodeURIComponent(cityId);
    }
    if (!params) return base;
    const sp = new URLSearchParams();
    Object.keys(params).forEach(function (k) {
      if (k === "sort") {
        const defaultSort = view === "activity" ? ACTIVITY_SORT_DEFAULT : COUNCIL_SORT_DEFAULT;
        if (!params[k] || params[k] === defaultSort) return;
      }
      if (params[k]) sp.set(k, params[k]);
    });
    const qs = sp.toString();
    return qs ? base + "?" + qs : base;
  }

  function navigateToHash(hashStr, replace, navOptions) {
    const targetHash = getNormalizedHash(hashStr);
    const opts = navOptions || {};
    if (state.modal.open) {
      closeModal({ skipHistorySync: true });
    }
    recordCurrentScroll();

    if (replace) {
      replaceCurrentHashState(targetHash);
      syncRouteFromHash({ scrollMode: opts.scrollMode || "keep", scrollY: opts.scrollY || 0 });
      return;
    }

    if (targetHash !== state.nav.currentHash) {
      state.nav.prevHash = state.nav.currentHash;
      state.nav.prevView = state.route.view;
      state.nav.seq += 1;
      state.nav.currentId = state.nav.seq;
      state.nav.currentHash = targetHash;
      if (window.history && window.history.pushState) {
        try {
          window.history.pushState({ navId: state.nav.currentId, hash: targetHash, modal: 0 }, "", targetHash);
        } catch (e) {
          window.location.hash = targetHash;
          return;
        }
      } else {
        window.location.hash = targetHash;
        return;
      }
      syncRouteFromHash({
        scrollMode: opts.scrollMode || "top",
        scrollY: typeof opts.scrollY === "number" ? opts.scrollY : 0
      });
      return;
    }

    syncRouteFromHash({
      scrollMode: opts.scrollMode || "top",
      scrollY: typeof opts.scrollY === "number" ? opts.scrollY : 0
    });
  }

  function syncRouteFromHash(scrollOpts) {
    if (state.modal.open) {
      closeModal({ skipHistorySync: true });
    }
    const opts = typeof scrollOpts === "boolean"
      ? { scrollMode: scrollOpts ? "top" : "keep", scrollY: 0 }
      : (scrollOpts || { scrollMode: "keep", scrollY: 0 });
    const parsed = parseHash(window.location.hash);
    state.route = parsed;
    state.nav.currentHash = getNormalizedHash(window.location.hash);
    state.nav.isRestoringScroll = true;

    // Sync view visibility & active tabs
    const viewIds = ["home", "city", "council", "proposals", "bids", "maintenance", "activity"];
    viewIds.forEach(function (v) {
      const el = document.getElementById("view-" + v);
      if (el) el.classList.toggle("hidden", parsed.view !== v);
    });

    const activeTab = parsed.view === "city"
      ? "home"
      : (parsed.view === "activity" ? "maintenance" : parsed.view);
    document.querySelectorAll("[data-tab]").forEach(function (btn) {
      const isAct = btn.getAttribute("data-tab") === activeTab;
      btn.setAttribute("aria-selected", isAct ? "true" : "false");
    });

    if (parsed.view === "home") {
      renderHome();
    } else if (parsed.view === "city") {
      renderCityDetail(parsed.cityId);
    } else if (parsed.view === "council") {
      applyCouncilParamsToControls(parsed.params);
      renderCouncilResults();
    } else if (parsed.view === "proposals") {
      applyProposalParamsToControls(parsed.params);
      renderProposals();
    } else if (parsed.view === "bids") {
      applyBidParamsToControls(parsed.params);
      renderBids();
    } else if (parsed.view === "maintenance") {
      renderMaintenance();
    } else if (parsed.view === "activity") {
      applyActivityParamsToControls(parsed.params);
      renderActivity();
    }

    updateHeaderHeightVar();

    if (opts.scrollMode === "restore") {
      const targetY = Math.max(0, Number(opts.scrollY) || 0);
      window.scrollTo(0, targetY);
      window.requestAnimationFrame(function () {
        window.scrollTo(0, targetY);
        state.nav.isRestoringScroll = false;
      });
    } else if (opts.scrollMode === "top") {
      window.scrollTo(0, 0);
      state.nav.isRestoringScroll = false;
    } else {
      state.nav.isRestoringScroll = false;
    }
  }

  /* ==========================================================================
     8. View 1: Home (自治体一覧)
     ========================================================================== */
  function countCouncilStatuses(items) {
    const counts = {
      total: items.length,
      confirmed: 0,
      provisional: 0,
      unknown: 0,
      withdrawn: 0,
      other: 0,
      rawConfirmed: 0,
      rawProvisional: 0,
      rawUnknown: 0,
      withdrawnByRawStatus: { confirmed: 0, provisional: 0, unknown: 0, other: 0 }
    };
    items.forEach(function (it) {
      if (it.status === "confirmed") counts.rawConfirmed += 1;
      else if (it.status === "provisional") counts.rawProvisional += 1;
      else if (it.status === "unknown") counts.rawUnknown += 1;

      if (isWithdrawnCouncil(it)) {
        counts.withdrawn += 1;
        if (it.status === "confirmed") counts.withdrawnByRawStatus.confirmed += 1;
        else if (it.status === "provisional") counts.withdrawnByRawStatus.provisional += 1;
        else if (it.status === "unknown") counts.withdrawnByRawStatus.unknown += 1;
        else counts.withdrawnByRawStatus.other += 1;
      } else if (it.status === "confirmed") {
        counts.confirmed += 1;
      } else if (it.status === "provisional") {
        counts.provisional += 1;
      } else if (it.status === "unknown") {
        counts.unknown += 1;
      } else {
        counts.other += 1;
      }
    });
    return counts;
  }

  function renderHome() {
    const summaryEl = document.getElementById("home-summary");
    const gridEl = document.getElementById("home-city-grid");
    const cityCountEl = document.getElementById("home-city-count");

    const councilItems = (state.data.councilIndex && state.data.councilIndex.items) || [];
    const proposalItems = (state.data.proposals && state.data.proposals.items) || [];
    const bidItems = (state.data.bids && state.data.bids.items) || [];
    const planItems = (state.data.plans && state.data.plans.items) || [];
    const budgetItems = (state.data.budgets && state.data.budgets.items) || [];
    const manifest = state.data.manifest;

    const cStat = countCouncilStatuses(councilItems);
    const newProposals = proposalItems.filter(function (p) { return !isOrderedProposal(p); });
    const orderedProposals = proposalItems.filter(function (p) { return isOrderedProposal(p); });

    const confPct = cStat.total ? (cStat.confirmed / cStat.total) * 100 : 0;
    const provPct = cStat.total ? (cStat.provisional / cStat.total) * 100 : 0;
    const unkPct = cStat.total ? (cStat.unknown / cStat.total) * 100 : 0;
    const wdPct = cStat.total ? (cStat.withdrawn / cStat.total) * 100 : 0;

    if (summaryEl) {
      const mLayers0 = (manifest && manifest.layers) || {};
      const baseYearMatch = /^(\d{4})-/.exec(String((manifest && manifest.generatedAt) || ""));
      const baseYear = baseYearMatch ? baseYearMatch[1] : "";
      const layerLine = [
        ["plans", "計画"], ["budgets", "予算"], ["bids", "入札"],
        ["proposals", "仮説"], ["council", "議会"]
      ].map(function (kv) {
        const info = mLayers0[kv[0]] || {};
        return kv[1] + formatCompactDate(info.updatedAt, baseYear);
      }).join("・");
      summaryEl.innerHTML =
        '<div class="compact-status">' +
          '<div class="compact-status-main">' +
            '<span><strong>議会 ' + escapeHtml(String(cStat.total)) + '件</strong></span>' +
            '<span><strong>仮説 ' + escapeHtml(String(proposalItems.length)) + '件</strong><span class="compact-status-paren">（新規' + escapeHtml(String(newProposals.length)) + '・既発注' + escapeHtml(String(orderedProposals.length)) + '）</span></span>' +
            '<span><strong>入札 ' + escapeHtml(String(bidItems.length)) + '件</strong></span>' +
          '</div>' +
          '<div class="status-bar status-bar-thin" aria-label="議会確認状況の割合">' +
            '<span class="status-seg-confirmed" style="width:' + confPct.toFixed(2) + '%"></span>' +
            '<span class="status-seg-provisional" style="width:' + provPct.toFixed(2) + '%"></span>' +
            '<span class="status-seg-unknown" style="width:' + unkPct.toFixed(2) + '%"></span>' +
            (cStat.withdrawn > 0 ? '<span class="status-seg-withdrawn" style="width:' + wdPct.toFixed(2) + '%"></span>' : "") +
          '</div>' +
          '<div class="compact-status-breakdown">' +
            '<span><span class="status-dot status-seg-confirmed" aria-hidden="true"></span>答弁確認済 ' + escapeHtml(String(cStat.confirmed)) + '</span>' +
            '<span><span class="status-dot status-seg-provisional" aria-hidden="true"></span>質問まで ' + escapeHtml(String(cStat.provisional)) + '</span>' +
            '<span><span class="status-dot status-seg-unknown" aria-hidden="true"></span>題名のみ ' + escapeHtml(String(cStat.unknown)) + '</span>' +
            (cStat.withdrawn > 0 ? '<span><span class="status-dot status-seg-withdrawn" aria-hidden="true"></span>答弁なし（取下等） ' + escapeHtml(String(cStat.withdrawn)) + '</span>' : "") +
          '</div>' +
          '<p class="compact-status-sub">更新: ' + escapeHtml(layerLine) +
          '　※「検討」は実施決定ではない／既発注は分離表示</p>' +
        '</div>';
    }

    if (cityCountEl) {
      cityCountEl.textContent = CITY_ORDER.length + "自治体";
    }

    if (gridEl) {
      const planMap = new Map(planItems.map(function (p) { return [p.cityId, p]; }));
      const budgetMap = new Map(budgetItems.map(function (b) { return [b.cityId, b]; }));

      gridEl.innerHTML = CITY_ORDER.map(function (city) {
        const cid = city.cityId;
        const cItems = councilItems.filter(function (x) { return x.cityId === cid; });
        const cityCStat = countCouncilStatuses(cItems);
        const pItems = proposalItems.filter(function (x) { return x.cityId === cid; });
        const pNewItems = pItems.filter(function (x) { return !isOrderedProposal(x); });
        const pNew = pNewItems.length;
        const pUrgent = pNewItems.filter(function (x) { return x.aiState === "urgent"; }).length;
        const pOrd = pItems.length - pNew;
        const bItems = bidItems.filter(function (x) { return x.cityId === cid; });
        const plan = planMap.get(cid);
        const budget = budgetMap.get(cid);

        const cityNextDates = pItems
          .map(function (p) {
            const n = state.notes[p.id];
            return n && typeof n.nextDate === "string" ? n.nextDate.trim() : "";
          })
          .filter(Boolean)
          .sort();
        const nearestNextDate = cityNextDates.length > 0 ? cityNextDates[0] : "";

        const policyBadge = plan && plan.mayorPolicy
          ? renderPolicyStatusBadge(plan.mayorPolicy.status)
          : '<span class="badge badge-unknown">施政方針: 未確認</span>';

        const budgetBadge = budget
          ? renderBudgetStatusBadge(budget.status)
          : '<span class="badge badge-unknown">予算: 未確認</span>';

        const councilSubText =
          "確認済 " + cityCStat.confirmed + "件 (" + formatPercent(cityCStat.confirmed, cityCStat.total) + ")" +
          (cityCStat.withdrawn > 0 ? "・取下" + cityCStat.withdrawn : "");

        const propSubText =
          "新規" + pNew + (pUrgent > 0 ? "（急ぎ" + pUrgent + "）" : "") + " / 既発注" + pOrd;

        const highlightBadges = [];
        if (pUrgent > 0) {
          highlightBadges.push('<span class="badge badge-urgent" data-city-urgent-count="' + escapeHtml(String(pUrgent)) + '">急ぎ仮説 ' + escapeHtml(String(pUrgent)) + '件</span>');
        }
        if (nearestNextDate) {
          highlightBadges.push(
            '<span class="badge badge-info" data-city-next-date="' + escapeHtml(nearestNextDate) + '">次回確認: ' +
            escapeHtml(nearestNextDate) +
            (cityNextDates.length > 1 ? ' 他' + escapeHtml(String(cityNextDates.length - 1)) + '件' : '') +
            '</span>'
          );
        }

        return '<article class="city-card" data-city-card="' + escapeHtml(cid) + '">' +
          '<div class="city-card-head">' +
            '<h3 class="city-card-name">' + escapeHtml(getCityName(cid)) + '</h3>' +
            '<div class="badge-row">' + policyBadge + budgetBadge + '</div>' +
          '</div>' +
          (highlightBadges.length ? '<div class="badge-row city-card-highlights">' + highlightBadges.join("") + '</div>' : "") +
          '<div class="city-metrics">' +
            '<div class="metric-box">' +
              '<span class="metric-box-label">営業仮説</span>' +
              '<span class="metric-box-val">' + escapeHtml(String(pItems.length)) + '件</span>' +
              '<span class="metric-box-sub">' + escapeHtml(propSubText) + '</span>' +
            '</div>' +
            '<div class="metric-box">' +
              '<span class="metric-box-label">議会</span>' +
              '<span class="metric-box-val">' + escapeHtml(String(cityCStat.total)) + '件</span>' +
              '<span class="metric-box-sub">' + escapeHtml(councilSubText) + '</span>' +
            '</div>' +
            '<div class="metric-box">' +
              '<span class="metric-box-label">入札</span>' +
              '<span class="metric-box-val">' + escapeHtml(String(bItems.length)) + '件</span>' +
              '<span class="metric-box-sub">落札記録</span>' +
            '</div>' +
          '</div>' +
          '<div class="city-card-foot">' +
            '<button type="button" class="btn btn-primary btn-block" data-open-city="' + escapeHtml(cid) + '">' + escapeHtml(getCityName(cid)) + 'の詳細を見る</button>' +
          '</div>' +
        '</article>';
      }).join("");
    }
  }

  /* ==========================================================================
     9. View 2: City Detail (自治体詳細)
     ========================================================================== */
  function renderCityDetail(cityId) {
    const root = document.getElementById("city-detail-root");
    const backTitleEl = document.getElementById("city-back-title");
    if (!root) return;

    if (!CITY_ID_SET.has(cityId)) {
      if (backTitleEl) backTitleEl.textContent = "";
      root.innerHTML =
        '<div class="empty-state">' +
          '<p>指定された自治体（' + escapeHtml(cityId || "未指定") + '）は見つかりません。</p>' +
          '<button type="button" class="btn btn-primary mt-8" data-nav-hash="#home">自治体一覧へ戻る</button>' +
        '</div>';
      return;
    }

    const cityName = getCityName(cityId);
    if (backTitleEl) backTitleEl.textContent = cityName;

    const plan = ((state.data.plans && state.data.plans.items) || []).find(function (p) { return p.cityId === cityId; });
    const budget = ((state.data.budgets && state.data.budgets.items) || []).find(function (b) { return b.cityId === cityId; });
    const proposals = ((state.data.proposals && state.data.proposals.items) || []).filter(function (p) { return p.cityId === cityId; });
    const newProposals = proposals.filter(function (p) { return !isOrderedProposal(p); }).sort(function (a, b) {
      const rank = function (x) { return x.aiState === "urgent" ? 0 : 1; };
      return rank(a) - rank(b);
    });
    const orderedProposals = proposals.filter(function (p) { return isOrderedProposal(p); });
    const bids = (state.searchCache.bidsByCity && state.searchCache.bidsByCity.get(cityId)) || [];
    const recentBids = bids.slice(0, 3);
    const moreBids = bids.slice(3);
    const bidExceptions = ((state.data.bids && state.data.bids.exceptions) || []).filter(function (ex) { return ex.cityId === cityId; });
    const bidDeleted = ((state.data.bids && state.data.bids.deletedRecords) || []).filter(function (dr) { return dr.cityId === cityId; });
    const councilAll = (state.searchCache.councilByCity && state.searchCache.councilByCity.get(cityId)) || [];
    const cStat = countCouncilStatuses(councilAll);
    const confirmedCouncil = sortCouncilByDateDesc(
      councilAll.filter(function (c) { return getEffectiveCouncilStatus(c) === "confirmed"; })
    );
    const recentConfirmed = confirmedCouncil.slice(0, 5);

    // Group sessions to separate answer-pending sessions dynamically from data
    const sessionGroups = {};
    councilAll.forEach(function (it) {
      const sk = it.sessionKey || "不明";
      if (!sessionGroups[sk]) sessionGroups[sk] = [];
      sessionGroups[sk].push(it);
    });
    const pendingSessionKeys = Object.keys(sessionGroups).sort().reverse().filter(function (sk) {
      const st = countCouncilStatuses(sessionGroups[sk]);
      return st.confirmed === 0 && (st.provisional + st.unknown) > 0;
    });
    const pendingSessionKeySet = new Set(pendingSessionKeys);
    const otherUnconfirmed = sortCouncilByDateDesc(
      councilAll.filter(function (c) {
        const eff = getEffectiveCouncilStatus(c);
        return (eff === "provisional" || eff === "unknown") && !pendingSessionKeySet.has(c.sessionKey || "不明");
      })
    );

    // 1. Hero
    let html =
      '<div class="city-hero">' +
        '<h1 id="heading-city">' + escapeHtml(cityName) + '</h1>' +
        '<div class="city-hero-meta">' +
          '<span>営業仮説: 新規' + escapeHtml(String(newProposals.length)) + '件 / 既発注フォロー' + escapeHtml(String(orderedProposals.length)) + '件</span>' +
          '<span>議会: ' + escapeHtml(String(cStat.total)) + '件（確認済 ' + escapeHtml(String(cStat.confirmed)) + '件・' + escapeHtml(formatPercent(cStat.confirmed, cStat.total)) + (cStat.withdrawn > 0 ? '・答弁なし ' + escapeHtml(String(cStat.withdrawn)) + '件' : '') + '）</span>' +
          '<span>入札: ' + escapeHtml(String(bids.length)) + '件</span>' +
        '</div>' +
      '</div>';

    // Anchor chips directly under Hero (pre-visit brief navigation)
    html +=
      '<div class="city-anchor-bar" id="city-anchor-bar" role="navigation" aria-label="自治体詳細セクション移動">' +
        '<button type="button" class="chip city-anchor-chip" data-scroll-target="city-sec-proposals">仮説 ' + escapeHtml(String(proposals.length)) + '</button>' +
        '<button type="button" class="chip city-anchor-chip" data-scroll-target="city-sec-council">議会 ' + escapeHtml(String(cStat.total)) + '</button>' +
        '<button type="button" class="chip city-anchor-chip" data-scroll-target="city-sec-bids">入札 ' + escapeHtml(String(bids.length)) + '</button>' +
        '<button type="button" class="chip city-anchor-chip" data-scroll-target="city-sec-plan-budget" data-open-accordion="city-plan-budget-accordion">計画・予算</button>' +
      '</div>';

    // ① Proposals (Separated: New -> Ordered Follow)
    html += '<section class="panel-block city-sec" id="city-sec-proposals" data-city-section="proposals" aria-label="この自治体の営業仮説">' +
      '<div class="panel-head-row">' +
        '<h2 class="section-title">営業仮説（' + escapeHtml(String(proposals.length)) + '件）</h2>' +
        '<button type="button" class="btn btn-secondary" data-nav-hash="' + escapeHtml(buildHash("proposals", { city: cityId })) + '">営業仮説タブで開く</button>' +
      '</div>';
    html += renderSeparatedProposalGroupsHtml(newProposals, orderedProposals);
    html += '</section>';

    // ② Recent Council (confirmed 3-5 items + collapsible pending sessions)
    html += '<section class="panel-block city-sec" id="city-sec-council" data-city-section="council" aria-label="この自治体の議会">' +
      '<div class="panel-head-row">' +
        '<h2 class="section-title">直近議会（全' + escapeHtml(String(cStat.total)) + '件・答弁確認済みの最新' + escapeHtml(String(recentConfirmed.length)) + '件表示）</h2>' +
        '<button type="button" class="btn btn-primary" data-nav-hash="' + escapeHtml(buildHash("council", { city: cityId })) + '">議会で絞り込む</button>' +
      '</div>' +
      '<div class="badge-row mb-12">' +
        '<span class="badge badge-confirmed">答弁確認済: ' + escapeHtml(String(cStat.confirmed)) + '件</span>' +
        '<span class="badge badge-provisional">質問まで確認: ' + escapeHtml(String(cStat.provisional)) + '件</span>' +
        '<span class="badge badge-unknown">題名のみ確認: ' + escapeHtml(String(cStat.unknown)) + '件</span>' +
        '<span class="badge badge-closed">答弁なし（取り下げ等）: ' + escapeHtml(String(cStat.withdrawn)) + '件</span>' +
      '</div>';
    if (recentConfirmed.length) {
      html += '<div class="card-stack" id="city-confirmed-council-list">' + recentConfirmed.map(renderCouncilCardHtml).join("") + '</div>';
    } else {
      html += '<div class="empty-state"><p>答弁確認済みの議会記録はまだありません。</p></div>';
    }

    pendingSessionKeys.forEach(function (sk) {
      const pItems = sortCouncilByDateDesc(sessionGroups[sk]);
      const pStat = countCouncilStatuses(pItems);
      const preview = pItems.slice(0, 10);
      html +=
        '<details class="disclosure mt-12" data-pending-session="' + escapeHtml(sk) + '">' +
          '<summary>' + escapeHtml(formatSessionKey(sk)) + '（答弁待ち：' + escapeHtml(String(pItems.length)) + '件）を見る</summary>' +
          '<div class="disclosure-body">' +
            '<p class="notice-note mb-8">会議録未公表等により答弁未確認の会期です（質問まで確認: ' + escapeHtml(String(pStat.provisional)) + '件 / 題名のみ確認: ' + escapeHtml(String(pStat.unknown)) + '件）。</p>' +
            '<div class="mb-12">' +
              '<button type="button" class="btn btn-secondary" data-nav-hash="' + escapeHtml(buildHash("council", { city: cityId, session: sk, sort: "newest" })) + '">' + escapeHtml(formatSessionKey(sk)) + 'の全' + escapeHtml(String(pItems.length)) + '件を議会検索で見る</button>' +
            '</div>' +
            '<div class="card-stack">' + preview.map(renderCouncilCardHtml).join("") + '</div>' +
            (pItems.length > preview.length ? '<p class="muted-text mt-8">※ 先頭' + escapeHtml(String(preview.length)) + '件を表示しています。残りは上のボタンから議会検索で確認できます。</p>' : "") +
          '</div>' +
        '</details>';
    });

    if (otherUnconfirmed.length > 0) {
      const otherPreview = otherUnconfirmed.slice(0, 5);
      html +=
        '<details class="disclosure mt-12" data-pending-other="true">' +
          '<summary>他会期の答弁待ち・未確認（' + escapeHtml(String(otherUnconfirmed.length)) + '件）を見る</summary>' +
          '<div class="disclosure-body">' +
            '<div class="mb-12">' +
              '<button type="button" class="btn btn-secondary" data-nav-hash="' + escapeHtml(buildHash("council", { city: cityId, status: "provisional" })) + '">未確認項目を議会検索で見る</button>' +
            '</div>' +
            '<div class="card-stack">' + otherPreview.map(renderCouncilCardHtml).join("") + '</div>' +
          '</div>' +
        '</details>';
    }
    html += '</section>';

    // ③ Recent Bids (latest 3 + collapsible remaining)
    html += '<section class="panel-block city-sec" id="city-sec-bids" data-city-section="bids" aria-label="この自治体の入札">' +
      '<div class="panel-head-row">' +
        '<h2 class="section-title">直近入札（全' + escapeHtml(String(bids.length)) + '件' + (bids.length > recentBids.length ? '・最新' + escapeHtml(String(recentBids.length)) + '件表示' : '') + '）</h2>' +
        '<button type="button" class="btn btn-secondary" data-nav-hash="' + escapeHtml(buildHash("bids", { city: cityId })) + '">入札検索で絞り込む</button>' +
      '</div>';
    if (bidExceptions.length) {
      html += '<div class="notice-card mb-12">' +
        '<p class="notice-title">入札取得例外（未確認区分あり）</p>' +
        '<ul class="bullet-list">' +
        bidExceptions.map(function (ex) {
          return '<li>[' + escapeHtml(ex.category || "区分不明") + '] ' + escapeHtml(ex.reason || "未確認") + '（' + escapeHtml(formatBidExceptionMetaText(ex)) + '）</li>';
        }).join("") +
        '</ul></div>';
    }
    if (bidDeleted.length) {
      html += '<details class="disclosure mb-12">' +
        '<summary>削除履歴を見る（' + escapeHtml(String(bidDeleted.length)) + '件）</summary>' +
        '<ul class="bullet-list">' +
        bidDeleted.map(function (dr) {
          return '<li>[' + escapeHtml(dr.category || "区分不明") + '] ' + escapeHtml(dr.title || dr.recordKey || "") +
            '（' + escapeHtml(formatExceptionStatus(dr.status || "DELETED")) +
            (dr.deletedAt ? '／削除日: ' + escapeHtml(dr.deletedAt) : '') + '）— ' + escapeHtml(dr.reason || "") + '</li>';
        }).join("") +
        '</ul></details>';
    }
    if (recentBids.length) {
      html += '<div class="card-stack" id="city-recent-bids-list">' + recentBids.map(renderBidCardHtml).join("") + '</div>';
      if (moreBids.length > 0) {
        const morePreview = moreBids.slice(0, 20);
        html +=
          '<details class="disclosure mt-12" id="city-bids-more-accordion" data-bids-more="true">' +
            '<summary>全件を見る（残り' + escapeHtml(String(moreBids.length)) + '件／全' + escapeHtml(String(bids.length)) + '件）</summary>' +
            '<div class="disclosure-body">' +
              '<div class="card-stack">' + morePreview.map(renderBidCardHtml).join("") + '</div>' +
              (moreBids.length > morePreview.length
                ? '<p class="muted-text mt-8">※ 直近' + escapeHtml(String(recentBids.length + morePreview.length)) + '件まで表示しています。残りは入札検索で確認できます。</p>' +
                  '<div class="mt-8"><button type="button" class="btn btn-secondary" data-nav-hash="' + escapeHtml(buildHash("bids", { city: cityId })) + '">全' + escapeHtml(String(bids.length)) + '件を入札検索で見る</button></div>'
                : "") +
            '</div>' +
          '</details>';
      }
    } else {
      html += '<div class="empty-state"><p>条件に合う記録が見つかりません。発注が無いことの証明ではありません。</p></div>';
    }
    html += '</section>';

    // ④ Plans, Mayor Policy & Budget (Accordion, initially closed)
    const policySummaryBadge = plan && plan.mayorPolicy
      ? renderPolicyStatusBadge(plan.mayorPolicy.status)
      : '<span class="badge badge-unknown">施政方針: 未確認</span>';
    const budgetSummaryBadge = budget
      ? renderBudgetStatusBadge(budget.status)
      : '<span class="badge badge-unknown">予算: 未確認</span>';

    html += '<section class="panel-block city-sec" id="city-sec-plan-budget" data-city-section="plan-budget" aria-label="計画・施政方針・予算">' +
      '<details class="disclosure city-plan-budget-disclosure" id="city-plan-budget-accordion">' +
        '<summary class="city-plan-budget-summary">' +
          '<span class="city-plan-budget-title">計画・施政方針・予算を見る</span>' +
          '<span class="badge-row">' + policySummaryBadge + budgetSummaryBadge + '</span>' +
        '</summary>' +
        '<div class="disclosure-body">' +
          '<h2 class="section-title mb-8">総合計画・DX計画・施政方針</h2>';
    if (plan) {
      const mp = plan.mayorPolicy || {};
      const pillarsHtml = Array.isArray(mp.keyPillars) && mp.keyPillars.length
        ? '<ul class="bullet-list">' + mp.keyPillars.map(function (k) { return '<li>' + escapeHtml(k) + '</li>'; }).join("") + '</ul>'
        : "";
      const mpLinks = [];
      if (safeHttpUrl(mp.url)) mpLinks.push(renderExternalLink(mp.url, "施政方針・公式ページ", "", "plans"));
      if (safeHttpUrl(mp.pdfUrl) && mp.pdfUrl !== mp.url) mpLinks.push(renderExternalLink(mp.pdfUrl, "公式PDF", "", "plans"));
      if (safeHttpUrl(mp.refCandidateUrl)) mpLinks.push(renderExternalLink(mp.refCandidateUrl, "参考候補ページ", "", "plans"));
      if (safeHttpUrl(mp.electionRefUrl)) mpLinks.push(renderExternalLink(mp.electionRefUrl, "選挙参考情報", "", "plans"));
      if (safeHttpUrl(plan.officialUrl)) mpLinks.push(renderExternalLink(plan.officialUrl, "自治体公式サイト", "", "plans"));

      let masterPeriodsHtml = "";
      if (plan.masterPlanPeriods) {
        const mpp = plan.masterPlanPeriods;
        masterPeriodsHtml =
          '<div class="kv-item">' +
            '<p class="kv-label">都市計画マスタープラン期間</p>' +
            '<p class="kv-value">目標年次: ' + escapeHtml(mpp.targetYear || "未確認") + ' / 長期展望: ' + escapeHtml(mpp.longTermOutlook || "未確認") + ' / 改定作業: ' + escapeHtml(mpp.revisionWorkPeriod || "未確認") + '</p>' +
            renderPlanSectionMetaAndLinks(mpp, "都市計画マスタープラン") +
          '</div>';
      }

      html += '<div class="kv-list mb-12">' +
        '<div class="kv-item">' +
          '<p class="kv-label">総合計画</p>' +
          '<p class="kv-value"><strong>' + escapeHtml(plan.comprehensivePlan && plan.comprehensivePlan.title || "未確認") + '</strong></p>' +
          '<p class="item-body-sub mt-8">' + escapeHtml(plan.comprehensivePlan && plan.comprehensivePlan.summary || "") + '</p>' +
          renderPlanSectionMetaAndLinks(plan.comprehensivePlan, "総合計画") +
        '</div>' +
        '<div class="kv-item">' +
          '<p class="kv-label">DX推進計画</p>' +
          '<p class="kv-value"><strong>' + escapeHtml(plan.dxPlan && plan.dxPlan.title || "未確認") + '</strong></p>' +
          '<p class="item-body-sub mt-8">' + escapeHtml(plan.dxPlan && plan.dxPlan.summary || "") + '</p>' +
          renderPlanSectionMetaAndLinks(plan.dxPlan, "DX計画") +
        '</div>' +
        masterPeriodsHtml +
        '<div class="kv-item">' +
          '<div class="badge-row mb-8">' + renderPolicyStatusBadge(mp.status) + '</div>' +
          '<p class="kv-label">施政方針</p>' +
          '<p class="kv-value"><strong>' + escapeHtml(mp.officialTitle || "未確認") + '</strong></p>' +
          '<p class="item-body-sub">首長: ' + escapeHtml(mp.mayorName || "未確認") + ' / 公表: ' + escapeHtml(mp.publishedDate || "未確認") + (mp.retrievedAt ? ' / 確認日: ' + escapeHtml(mp.retrievedAt) : '') + '</p>' +
          pillarsHtml +
          '<div class="plan-links-row mt-8">' +
            (mpLinks.length ? mpLinks.join(" ") : '<span class="badge badge-spec-none">公式URL未登録</span>') +
            (!safeHttpUrl(mp.pdfUrl) ? ' <span class="badge badge-neutral">PDFなし</span>' : "") +
          '</div>' +
          renderVerificationNoteDisclosure(mp.verificationNote) +
        '</div>' +
      '</div>';
    } else {
      html += '<p class="muted-text mb-12">計画・施政方針データが読み込まれていません。</p>';
    }

    html += '<div class="city-budget-subblock">' +
      '<h2 class="section-title mb-8">予算</h2>';
    if (budget) {
      html +=
        '<div class="badge-row mb-8">' + renderBudgetStatusBadge(budget.status) + ' <span class="tag">' + escapeHtml(budget.budgetType || "区分未確認") + '</span></div>' +
        '<div class="kv-list">' +
          '<div class="kv-item"><p class="kv-label">予算概要</p><p class="kv-value">' + escapeHtml(budget.title || "未確認") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">金額記載（データ原文・換算なし）</p><p class="kv-value"><strong>' + escapeHtml(budget.amount || "未確認") + '</strong></p></div>' +
          '<div class="kv-item"><p class="kv-label">関連部署</p><p class="kv-value">' + escapeHtml(budget.dept || "未確認") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">公式予算ページ</p><p class="kv-value">' +
            (safeHttpUrl(budget.officialUrl)
              ? renderExternalLink(budget.officialUrl, "公式予算ページ", "", "budgets")
              : '<span class="muted-text">予算原典URL未登録</span>') +
          '</p>' + renderBudgetSourcesAndItemsHtml(budget, "") + '</div>' +
        '</div>' +
        renderVerificationNoteDisclosure(budget.note, "予算確認注記");
    } else {
      html += '<p class="muted-text">予算データが読み込まれていません。</p>';
    }
    html += '</div></div></details></section>';

    root.innerHTML = html;
  }

  /* ==========================================================================
     10. View 3: Council (議会)
     ========================================================================== */
  function applyCouncilParamsToControls(params) {
    const p = params || {};
    state.councilFilter = {
      city: p.city || "",
      session: p.session || "",
      status: p.status || "",
      field: p.field || "",
      progress: p.progress || "",
      q: p.q || "",
      sort: p.sort === "newest" ? "newest" : COUNCIL_SORT_DEFAULT
    };

    const setVal = function (id, val) {
      const el = document.getElementById(id);
      if (el && el.value !== val) el.value = val;
    };
    setVal("council-city", state.councilFilter.city);
    setVal("council-session", state.councilFilter.session);
    setVal("council-status", state.councilFilter.status);
    setVal("council-field", state.councilFilter.field);
    setVal("council-progress", state.councilFilter.progress);
    const qEl = document.getElementById("council-q");
    if (qEl && !state.ime.council && qEl.value !== state.councilFilter.q) {
      qEl.value = state.councilFilter.q;
    }
  }

  function readCouncilControlsAndSyncUrl() {
    const getVal = function (id) {
      const el = document.getElementById(id);
      return el ? el.value : "";
    };
    state.councilFilter = {
      city: getVal("council-city"),
      session: getVal("council-session"),
      status: getVal("council-status"),
      field: getVal("council-field"),
      progress: getVal("council-progress"),
      q: getVal("council-q").trim(),
      sort: state.councilFilter.sort === "newest" ? "newest" : COUNCIL_SORT_DEFAULT
    };

    const hash = buildHash("council", state.councilFilter);
    replaceCurrentHashState(hash);
    renderCouncilResults();
  }

  function syncCouncilUiControls() {
    const f = state.councilFilter;
    const latestConfirmedSk = getLatestConfirmedSessionKey(f.city);

    const confirmedBtn = document.querySelector('[data-council-preset="confirmed"]');
    if (confirmedBtn) {
      confirmedBtn.setAttribute("aria-pressed", f.status === "confirmed" ? "true" : "false");
    }
    const latestBtn = document.querySelector('[data-council-preset="latest"]');
    if (latestBtn) {
      const isLatestActive = Boolean(latestConfirmedSk) && f.session === latestConfirmedSk;
      latestBtn.setAttribute("aria-pressed", isLatestActive ? "true" : "false");
    }

    document.querySelectorAll("[data-council-sort]").forEach(function (btn) {
      const isAct = btn.getAttribute("data-council-sort") === f.sort;
      btn.setAttribute("aria-pressed", isAct ? "true" : "false");
    });

    const activeCount = [f.city, f.session, f.status, f.field, f.progress].filter(Boolean).length;
    const badgeEl = document.getElementById("council-active-filter-count");
    if (badgeEl) {
      if (activeCount > 0) {
        badgeEl.textContent = "適用中 " + activeCount + "件";
        badgeEl.classList.remove("hidden");
      } else {
        badgeEl.textContent = "";
        badgeEl.classList.add("hidden");
      }
    }
  }

  function filterCouncilItems() {
    const f = state.councilFilter;
    const sc = state.searchCache;
    let source;
    if (sc && sc.councilSortedNewest && sc.councilSortedNewest.length > 0) {
      const isConfirmedFirst = f.sort !== "newest";
      if (f.city) {
        source = (isConfirmedFirst ? sc.councilByCityConfirmedFirst.get(f.city) : sc.councilByCityNewest.get(f.city)) || [];
      } else {
        source = isConfirmedFirst ? sc.councilSortedConfirmedFirst : sc.councilSortedNewest;
      }
    } else {
      const all = (state.data.councilIndex && state.data.councilIndex.items) || [];
      source = sortCouncilItems(f.city ? all.filter(function (it) { return it.cityId === f.city; }) : all, f.sort);
    }
    const tokens = splitQueryTokens(f.q);

    return source.filter(function (it) {
      if (f.session && it.sessionKey !== f.session) return false;
      if (f.status) {
        if (f.status === "withdrawn") {
          if (!isWithdrawnCouncil(it)) return false;
        } else {
          if (isWithdrawnCouncil(it)) return false;
          if (it.status !== f.status) return false;
        }
      }
      if (f.field) {
        if (!Array.isArray(it.pascoFields) || it.pascoFields.indexOf(f.field) === -1) return false;
      }
      if (f.progress && it.progressBucket !== f.progress) return false;
      if (tokens.length > 0) {
        const hay = getCouncilSearchHay(it);
        for (let i = 0; i < tokens.length; i++) {
          if (hay.indexOf(tokens[i]) === -1) return false;
        }
      }
      return true;
    });
  }

  function renderCouncilCardHtml(item) {
    const fieldsHtml = (item.pascoFields || []).map(function (f) {
      return '<span class="tag">' + escapeHtml(f) + '</span>';
    }).join("");
    const progressText = formatProgressDisplay(item.progressBucket, item.progress);
    const sessionDisp = item.session
      ? item.session + (item.sessionKey ? " (" + formatSessionKey(item.sessionKey) + ")" : "")
      : formatSessionKey(item.sessionKey);

    return '<article class="item-card">' +
      '<div class="badge-row">' +
        '<span class="badge badge-info">' + escapeHtml(getCityName(item.cityId)) + '</span>' +
        (item.closed === "withdrawn" ? '<span class="badge badge-closed">答弁なし（取り下げ等）</span>' : renderCouncilStatusBadge(item.status)) +
        '<span class="tag">' + escapeHtml(formatMeetingDate(item.meetingDate)) + '</span>' +
      '</div>' +
      '<h3 class="item-card-title">' + escapeHtml(item.theme || "テーマ未記載") + '</h3>' +
      '<div class="item-meta-row">' +
        '<span>会期: ' + escapeHtml(sessionDisp) + '</span>' +
        '<span>進捗: ' + escapeHtml(progressText) + '</span>' +
      '</div>' +
      '<p class="item-body-text"><strong>質問要約:</strong> ' + escapeHtml(item.questionSummary || "未記載") + '</p>' +
      '<p class="item-body-sub"><strong>答弁要約:</strong> ' + escapeHtml(item.answerSummary || "未記載") + '</p>' +
      (fieldsHtml ? '<div class="badge-row">' + fieldsHtml + '</div>' : "") +
      '<div class="item-card-foot">' +
        '<span class="muted-text">ID: ' + escapeHtml(item.id) + '</span>' +
        '<button type="button" class="btn btn-secondary" data-open-council="' + escapeHtml(item.id) + '" data-city-id="' + escapeHtml(item.cityId) + '">詳細・出典を見る</button>' +
      '</div>' +
    '</article>';
  }

  function renderCouncilResults() {
    const metaEl = document.getElementById("council-result-meta");
    const listEl = document.getElementById("council-list");
    const moreWrap = document.getElementById("council-more-wrap");
    const moreBtn = document.getElementById("btn-council-more");

    syncCouncilUiControls();

    const all = (state.data.councilIndex && state.data.councilIndex.items) || [];
    const filterKey = JSON.stringify(state.councilFilter);
    if (filterKey !== state.councilFilterKey) {
      state.councilFilterKey = filterKey;
      state.councilLimit = COUNCIL_PAGE_SIZE;
    }

    const filtered = filterCouncilItems();
    const visible = filtered.slice(0, state.councilLimit);

    if (metaEl) {
      metaEl.textContent = "全" + all.length + "件中 " + filtered.length + "件ヒット（" + visible.length + "件表示中）";
    }

    if (listEl) {
      if (filtered.length === 0) {
        listEl.innerHTML =
          '<div class="empty-state">' +
            '<p><strong>条件に合う議会記録が見つかりません。</strong></p>' +
            '<p>該当する議論が無いことの証明ではありません。検索語を短くするか絞り込み条件を緩めてお試しください。</p>' +
          '</div>';
      } else {
        listEl.innerHTML = visible.map(renderCouncilCardHtml).join("");
      }
    }

    if (moreWrap && moreBtn) {
      const remaining = filtered.length - visible.length;
      if (remaining > 0) {
        const nextChunk = Math.min(COUNCIL_PAGE_SIZE, remaining);
        moreBtn.textContent = "もっと見る（あと" + remaining + "件中 " + nextChunk + "件を表示）";
        moreWrap.classList.remove("hidden");
      } else {
        moreWrap.classList.add("hidden");
      }
    }
  }

  /* ==========================================================================
     11. View 4: Proposals (営業仮説)
     ========================================================================== */
  function applyProposalParamsToControls(params) {
    const p = params || {};
    state.proposalFilter = {
      city: p.city || "",
      state: p.state || ""
    };
    const citySel = document.getElementById("prop-city");
    const stateSel = document.getElementById("prop-state");
    if (citySel) citySel.value = state.proposalFilter.city;
    if (stateSel) stateSel.value = state.proposalFilter.state;
  }

  function readProposalControlsAndSyncUrl() {
    const citySel = document.getElementById("prop-city");
    const stateSel = document.getElementById("prop-state");
    state.proposalFilter = {
      city: citySel ? citySel.value : "",
      state: stateSel ? stateSel.value : ""
    };
    const hash = buildHash("proposals", state.proposalFilter);
    replaceCurrentHashState(hash);
    renderProposals();
  }

  function renderProposalCardHtml(p) {
    const ordered = isOrderedProposal(p);
    const note = state.notes[p.id];
    const decLabel = note && note.decision ? getDecisionLabel(note.decision) : "";
    const cardCls = ordered
      ? "item-card item-card-ordered"
      : (p.aiState === "urgent" ? "item-card item-card-urgent" : "item-card item-card-nurture");

    const servicesHtml = (p.services || []).map(function (s) {
      return '<span class="tag">' + escapeHtml(s) + '</span>';
    }).join("");

    const noteBadges = [];
    if (decLabel) noteBadges.push('<span class="badge badge-info">メモ判断: ' + escapeHtml(decLabel) + '</span>');
    if (note && note.nextDate) noteBadges.push('<span class="tag">次回確認: ' + escapeHtml(note.nextDate) + '</span>');
    if (note && note.memo) noteBadges.push('<span class="tag">メモ記載あり</span>');

    const checkQuestions = normalizeCheckQuestions(p);
    const validQIds = new Set(checkQuestions.map(function (q) { return q.id; }));
    const noteChecked = note && Array.isArray(note.checked)
      ? migrateCheckedArrayForProposal(p, note.checked).checked
      : [];
    const checkedCount = noteChecked.filter(function (id) { return validQIds.has(id); }).length;
    const questionPreviewHtml = checkQuestions.length > 0
      ? '<div class="proposal-question-preview" data-question-count="' + escapeHtml(String(checkQuestions.length)) + '">' +
          '<p class="proposal-question-label">確認質問（全' + escapeHtml(String(checkQuestions.length)) + '問' + (checkedCount > 0 ? '・確認済' + escapeHtml(String(checkedCount)) : '') + '）</p>' +
          '<p class="proposal-question-first">' + escapeHtml(checkQuestions[0].text) + '</p>' +
        '</div>'
      : "";

    const ev = getProposalEvidenceCounts(p);
    const evChip = function (label, count) {
      return '<span class="evidence-chip' + (count === 0 ? ' evidence-chip-zero' : '') + '">' +
        escapeHtml(label) + ' ' + escapeHtml(String(count)) + '</span>';
    };
    const evidenceChipsHtml =
      '<div class="evidence-chip-row" aria-label="根拠件数">' +
        '<span class="evidence-chip evidence-chip-total">根拠 計' + escapeHtml(String(ev.total)) + '件</span>' +
        evChip("計画", ev.plans) +
        evChip("予算", ev.budgets) +
        evChip("入札", ev.bids) +
        evChip("議会", ev.councils) +
      '</div>';

    return '<article class="' + cardCls + '" data-proposal-card="' + escapeHtml(p.id) + '">' +
      '<div class="badge-row">' +
        '<span class="badge badge-info">' + escapeHtml(getCityName(p.cityId)) + '</span>' +
        renderProposalStateBadge(p) +
        renderConfidenceBadge(p.confidence) +
        (p.policyBasis && p.policyBasis.status ? renderPolicyStatusBadge(p.policyBasis.status) : "") +
      '</div>' +
      '<h3 class="item-card-title">' + escapeHtml(p.title || "無題") + '</h3>' +
      '<p class="item-body-sub"><strong>対象部署:</strong> ' + escapeHtml(p.targetDept || "未記載") + '</p>' +
      renderProposalSummary30Html(p, "card") +
      questionPreviewHtml +
      (p.whyNow && p.whyNow.budgetBid ? '<p class="item-body-text"><strong>予算・入札状況:</strong> ' + escapeHtml(p.whyNow.budgetBid) + '</p>' : "") +
      evidenceChipsHtml +
      (servicesHtml ? '<div class="badge-row">' + servicesHtml + '</div>' : "") +
      (noteBadges.length ? '<div class="badge-row">' + noteBadges.join("") + '</div>' : "") +
      '<div class="item-card-foot">' +
        '<span class="muted-text">' + (ordered ? "新規提案候補には含めません" : "詳細から確認質問・根拠と訪問メモを確認") + '</span>' +
        '<button type="button" class="btn btn-secondary" data-open-proposal="' + escapeHtml(p.id) + '">詳細・根拠・メモ</button>' +
      '</div>' +
    '</article>';
  }

  function renderSeparatedProposalGroupsHtml(newList, orderedList) {
    if (newList.length === 0 && orderedList.length === 0) {
      return '<div class="empty-state"><p>条件に合う営業仮説が見つかりません。</p></div>';
    }
    let html = "";
    if (newList.length > 0) {
      html +=
        '<div class="proposal-group">' +
          '<div class="proposal-group-head proposal-group-new">' +
            '<h3 class="proposal-group-title">新規提案候補（急ぎ・仕込み）</h3>' +
            '<span class="meta-pill">' + escapeHtml(String(newList.length)) + '件</span>' +
          '</div>' +
          '<div class="card-stack">' + newList.map(renderProposalCardHtml).join("") + '</div>' +
        '</div>';
    }
    if (orderedList.length > 0) {
      html +=
        '<div class="proposal-group">' +
          '<div class="proposal-group-head proposal-group-ordered">' +
            '<h3 class="proposal-group-title">既発注・フォロー（新規提案から除外）</h3>' +
            '<span class="meta-pill">' + escapeHtml(String(orderedList.length)) + '件</span>' +
          '</div>' +
          '<div class="card-stack">' + orderedList.map(renderProposalCardHtml).join("") + '</div>' +
        '</div>';
    }
    return html;
  }

  function renderProposals() {
    const metaEl = document.getElementById("proposals-result-meta");
    const listEl = document.getElementById("proposals-list");
    const all = (state.data.proposals && state.data.proposals.items) || [];
    const f = state.proposalFilter;

    const filtered = all.filter(function (p) {
      if (f.city && p.cityId !== f.city) return false;
      if (f.state === "new_only" && isOrderedProposal(p)) return false;
      if (f.state === "ordered_follow" && !isOrderedProposal(p)) return false;
      if ((f.state === "urgent" || f.state === "nurture") && (isOrderedProposal(p) || p.aiState !== f.state)) return false;
      return true;
    });

    const newList = filtered.filter(function (p) { return !isOrderedProposal(p); });
    const orderedList = filtered.filter(function (p) { return isOrderedProposal(p); });

    // Sort urgent before nurture inside newList
    newList.sort(function (a, b) {
      const rank = function (x) { return x.aiState === "urgent" ? 0 : 1; };
      return rank(a) - rank(b);
    });

    if (metaEl) {
      metaEl.textContent = "全" + all.length + "件中 " + filtered.length + "件表示（新規候補 " + newList.length + "件 / 既発注・フォロー " + orderedList.length + "件）";
    }
    if (listEl) {
      listEl.innerHTML = renderSeparatedProposalGroupsHtml(newList, orderedList);
    }
  }

  /* ==========================================================================
     12. View 5: Bids (入札検索)
     ========================================================================== */
  function applyBidParamsToControls(params) {
    const p = params || {};
    state.bidFilter = {
      city: p.city || "",
      category: p.category || "",
      verification: p.verification || "",
      q: p.q || ""
    };
    const citySel = document.getElementById("bid-city");
    const catSel = document.getElementById("bid-category");
    const verSel = document.getElementById("bid-verification");
    const qEl = document.getElementById("bid-q");
    if (citySel) citySel.value = state.bidFilter.city;
    if (catSel) catSel.value = state.bidFilter.category;
    if (verSel) verSel.value = state.bidFilter.verification;
    if (qEl && !state.ime.bid && qEl.value !== state.bidFilter.q) {
      qEl.value = state.bidFilter.q;
    }
  }

  function readBidControlsAndSyncUrl() {
    const citySel = document.getElementById("bid-city");
    const catSel = document.getElementById("bid-category");
    const verSel = document.getElementById("bid-verification");
    const qEl = document.getElementById("bid-q");
    state.bidFilter = {
      city: citySel ? citySel.value : "",
      category: catSel ? catSel.value : "",
      verification: verSel ? verSel.value : "",
      q: qEl ? qEl.value.trim() : ""
    };
    const hash = buildHash("bids", state.bidFilter);
    replaceCurrentHashState(hash);
    renderBids();
  }

  function renderBidCardHtml(b) {
    const participantsCount = typeof b.participantsCount === "number"
      ? b.participantsCount
      : (Array.isArray(b.participants) ? b.participants.length : 0);
    const contractText = formatContractStatus(b.contractStatus);
    const contractCls = !b.contractStatus || b.contractStatus === "UNKNOWN" ? "badge-unknown" : "badge-ok";
    const amountBasisLabel = formatAmountBasis(b.amountBasis);
    const isNonTotalAmount = b.amountBasis && b.amountBasis !== "total";
    const isUnverifiedBid = b.verificationStatus === "UNVERIFIED";
    const linkedProps = (getBidKey(b) && state.backlinks.bidToProposals.get(getBidKey(b))) || [];
    const isPortal = classifyUrlSpecificity(b.officialUrl, "bids", b) === "portal";
    const portalCopyBtn = isPortal ? renderBidPortalCopyButton(b, "管理番号コピー＋ポータルを開く") : "";
    const sourceFootHtml = isPortal && portalCopyBtn
      ? '<div class="source-link-wrap">' + portalCopyBtn + renderSpecificityBadge(b.officialUrl, "bids", b) + '</div>'
      : renderExternalLink(b.officialUrl, "出典リンク", "", "bids", b);

    return '<article class="item-card" data-bid-verif="' + escapeHtml(b.verificationStatus || "") + '">' +
      '<div class="badge-row">' +
        '<span class="badge badge-info">' + escapeHtml(getCityName(b.cityId)) + '</span>' +
        '<span class="tag">' + escapeHtml(b.openDate || "開札日未確認") + '</span>' +
        '<span class="tag">' + escapeHtml(b.category || "区分未確認") + '</span>' +
        (b.controlNo ? '<span class="tag">管理番号: ' + escapeHtml(b.controlNo) + '</span>' : "") +
        (isUnverifiedBid ? '<span class="badge badge-warn">原票未照合</span>' : "") +
        (isNonTotalAmount ? '<span class="badge badge-warn">' + escapeHtml(amountBasisLabel) + '</span>' : "") +
        (participantsCount > 0 ? '<span class="badge badge-confirmed">応札者情報あり (' + escapeHtml(String(participantsCount)) + '者' + (b.participantsIncomplete ? '・落札者のみ' : '') + ')</span>' : "") +
        (linkedProps.length > 0 ? '<span class="badge badge-info">関連仮説 ' + escapeHtml(String(linkedProps.length)) + '件</span>' : "") +
        (b.dataQualityFlag || b.deletionRecommended ? '<span class="badge badge-warn">実在未確認フラグあり</span>' : "") +
      '</div>' +
      '<h3 class="item-card-title">' + escapeHtml(b.title || "案件名未記載") + '</h3>' +
      '<p class="item-body-sub"><strong>発注部署:</strong> ' + escapeHtml(b.office || "未確認") + '</p>' +
      '<p class="item-body-text"><strong>落札者:</strong> ' + escapeHtml(b.winner || "未確認") + (b.winnerCorpNo ? ' <span class="muted-text">（法人番号: ' + escapeHtml(b.winnerCorpNo) + '）</span>' : "") + '</p>' +
      '<p class="item-body-text"><strong>金額（記載値）:</strong> ' + escapeHtml(formatBidAmount(b.amount)) + ' <span class="muted-text">／ ' + escapeHtml(b.priceBasis || "税・価格区分未確認") + '</span></p>' +
      '<div class="badge-row"><span class="badge ' + contractCls + '">' + escapeHtml(contractText) + '</span></div>' +
      '<div class="item-card-foot">' +
        sourceFootHtml +
        '<button type="button" class="btn btn-secondary" data-open-bid="' + escapeHtml(b.recordKey || b.controlNo || "") + '">詳細を見る</button>' +
      '</div>' +
    '</article>';
  }

  function renderBids() {
    const metaEl = document.getElementById("bids-result-meta");
    const listEl = document.getElementById("bids-list");
    const exBox = document.getElementById("bids-exceptions-box");
    const moreWrap = document.getElementById("bids-more-wrap");
    const moreBtn = document.getElementById("btn-bids-more");
    const all = (state.data.bids && state.data.bids.items) || [];
    const exceptions = (state.data.bids && state.data.bids.exceptions) || [];
    const deletedRecords = (state.data.bids && state.data.bids.deletedRecords) || [];
    const f = state.bidFilter;
    const filterKey = JSON.stringify(f);
    if (filterKey !== state.bidFilterKey) {
      state.bidFilterKey = filterKey;
      state.bidLimit = BID_PAGE_SIZE;
    }
    const tokens = splitQueryTokens(f.q);
    const sc = state.searchCache;
    const bidSource = (sc && sc.bidsSorted && sc.bidsSorted.length > 0)
      ? (f.city ? (sc.bidsByCity.get(f.city) || []) : sc.bidsSorted)
      : sortBidsByOpenDateDesc(f.city ? all.filter(function (b) { return b.cityId === f.city; }) : all);

    const filtered = bidSource.filter(function (b) {
      if (f.category && b.category !== f.category) return false;
      if (f.verification === "verified") {
        if (b.verificationStatus !== "VERIFIED" && b.verificationStatus !== "VERIFIED_CORRECTED") return false;
      } else if (f.verification === "unverified") {
        if (b.verificationStatus !== "UNVERIFIED") return false;
      }
      if (tokens.length > 0) {
        const hay = getBidSearchHay(b);
        for (let i = 0; i < tokens.length; i++) {
          if (hay.indexOf(tokens[i]) === -1) return false;
        }
      }
      return true;
    });
    const unverifiedInFiltered = filtered.filter(function (b) {
      return b.verificationStatus === "UNVERIFIED";
    }).length;
    const visible = filtered.slice(0, state.bidLimit);

    if (exBox) {
      const relevantEx = f.city
        ? exceptions.filter(function (ex) { return ex.cityId === f.city; })
        : exceptions;
      const relevantDel = f.city
        ? deletedRecords.filter(function (dr) { return dr.cityId === f.city; })
        : deletedRecords;
      let exHtml = "";
      if (relevantEx.length > 0) {
        exHtml +=
          '<details class="disclosure">' +
            '<summary>取得例外・未確認区分を見る（' + escapeHtml(String(relevantEx.length)) + '件）</summary>' +
            '<ul class="bullet-list">' +
            relevantEx.map(function (ex) {
              return '<li><strong>' + escapeHtml(getCityName(ex.cityId)) + '</strong> [' + escapeHtml(ex.category || "") + ']: ' + escapeHtml(ex.reason || "") + '（' + escapeHtml(formatBidExceptionMetaText(ex)) + '）</li>';
            }).join("") +
            '</ul>' +
          '</details>';
      }
      if (relevantDel.length > 0) {
        exHtml +=
          '<details class="disclosure' + (exHtml ? ' mt-8' : '') + '">' +
            '<summary>削除履歴を見る（' + escapeHtml(String(relevantDel.length)) + '件）</summary>' +
            '<ul class="bullet-list">' +
            relevantDel.map(function (dr) {
              return '<li><strong>' + escapeHtml(getCityName(dr.cityId)) + '</strong> [' + escapeHtml(dr.category || "") + '] ' +
                escapeHtml(dr.title || dr.recordKey || "") + '（' + escapeHtml(formatExceptionStatus(dr.status || "DELETED")) +
                (dr.deletedAt ? '／削除日: ' + escapeHtml(dr.deletedAt) : '') + '）— ' + escapeHtml(dr.reason || "") + '</li>';
            }).join("") +
            '</ul>' +
          '</details>';
      }
      exBox.innerHTML = exHtml;
    }

    if (metaEl) {
      const unvNote = unverifiedInFiltered > 0 ? "（うち原票未照合 " + unverifiedInFiltered + "件）" : "";
      metaEl.textContent = visible.length < filtered.length
        ? "全" + all.length + "件中 " + filtered.length + "件ヒット" + unvNote + "（" + visible.length + "件表示中）"
        : "全" + all.length + "件中 " + filtered.length + "件表示" + unvNote;
    }

    if (listEl) {
      if (filtered.length === 0) {
        listEl.innerHTML =
          '<div class="empty-state">' +
            '<p><strong>条件に合う記録が見つかりません。発注が無いことの証明ではありません。</strong></p>' +
            '<p>取得対象外・未公表区分や表記ゆれにより表示されない場合があります。</p>' +
          '</div>';
      } else {
        listEl.innerHTML = visible.map(renderBidCardHtml).join("");
      }
    }

    if (moreWrap && moreBtn) {
      const remaining = filtered.length - visible.length;
      if (remaining > 0) {
        const nextChunk = Math.min(BID_PAGE_SIZE, remaining);
        moreBtn.textContent = "もっと見る（あと" + remaining + "件中 " + nextChunk + "件を表示）";
        moreWrap.classList.remove("hidden");
      } else {
        moreWrap.classList.add("hidden");
      }
    }
  }

  /* ==========================================================================
     13. View 6: Maintenance (メンテナンス・自己診断・メモ管理)
     ========================================================================== */
  function countNonEmptyNotesInMap(notesObj) {
    if (!notesObj || typeof notesObj !== "object") return 0;
    return Object.keys(notesObj).filter(function (k) {
      const n = notesObj[k];
      return n && (n.decision || (typeof n.memo === "string" && n.memo.trim()) || n.nextDate || (Array.isArray(n.checked) && n.checked.length > 0));
    }).length;
  }

  function countSavedNotes() {
    return countNonEmptyNotesInMap(state.notes);
  }

  function applyProductKeywordsSearch() {
    const input = document.getElementById("maint-pk-search");
    state.productKeywordsQuery = input ? input.value : "";
    renderProductKeywordsSection();
  }

  function renderProductKeywordsSection() {
    const countEl = document.getElementById("maint-pk-count");
    const metaEl = document.getElementById("maint-pk-meta");
    const resultMetaEl = document.getElementById("maint-pk-result-meta");
    const bodyEl = document.getElementById("maint-pk-body");
    const clearBtn = document.getElementById("btn-maint-pk-clear");
    const searchInput = document.getElementById("maint-pk-search");

    if (!bodyEl) return;

    const query = state.productKeywordsQuery || "";
    if (searchInput && searchInput.value !== query) {
      searchInput.value = query;
    }
    if (clearBtn) {
      clearBtn.classList.toggle("hidden", query.trim() === "");
    }

    const pk = state.productKeywords;
    if (pk.status === "idle" || pk.status === "loading") {
      if (countEl) countEl.textContent = "読込中...";
      if (resultMetaEl) resultMetaEl.textContent = "";
      bodyEl.innerHTML = '<p class="muted-text">商材キーワード台帳を読み込んでいます...</p>';
      return;
    }

    if (pk.status === "error") {
      if (countEl) countEl.textContent = "読込失敗";
      if (resultMetaEl) resultMetaEl.textContent = "";
      bodyEl.innerHTML =
        '<div class="alert-box alert-error" id="maint-pk-error" role="alert">' +
          '<p class="alert-title">商材キーワード台帳を読み込めませんでした</p>' +
          '<p class="muted-text mb-8">' + escapeHtml(pk.error || "読み込み失敗") + '</p>' +
          '<button type="button" class="btn btn-secondary" id="btn-maint-pk-retry">再試行</button>' +
        '</div>';
      return;
    }

    const data = pk.data || {};
    const allItems = Array.isArray(data.items) ? data.items : [];
    const categoryOrder = [];
    const catSeen = new Set();
    if (Array.isArray(data.categories)) {
      data.categories.forEach(function (cat) {
        if (typeof cat === "string" && cat && !catSeen.has(cat)) {
          catSeen.add(cat);
          categoryOrder.push(cat);
        }
      });
    }
    allItems.forEach(function (item) {
      const cats = Array.isArray(item && item.categories) ? item.categories : [];
      cats.forEach(function (cat) {
        if (typeof cat === "string" && cat && !catSeen.has(cat)) {
          catSeen.add(cat);
          categoryOrder.push(cat);
        }
      });
    });

    const totalByCategory = {};
    categoryOrder.forEach(function (cat) {
      totalByCategory[cat] = 0;
    });
    allItems.forEach(function (item) {
      const cats = Array.isArray(item && item.categories) ? item.categories : [];
      cats.forEach(function (cat) {
        if (Object.prototype.hasOwnProperty.call(totalByCategory, cat)) {
          totalByCategory[cat] += 1;
        }
      });
    });

    const tokens = splitQueryTokens(query);
    const isSearching = tokens.length > 0;
    const activePriority = state.productKeywordsPriority || "all";
    const isPriorityFiltering = activePriority !== "all";
    const shouldOpen = isSearching || isPriorityFiltering;

    const prioCounts = { "重点": 0, "通常": 0, "対象外": 0 };
    allItems.forEach(function (item) {
      const pkVal = item && typeof item.priority === "string" ? item.priority : "";
      if (Object.prototype.hasOwnProperty.call(prioCounts, pkVal)) {
        prioCounts[pkVal] += 1;
      }
    });

    const prioFilterGroup = document.getElementById("maint-pk-priority-filters");
    if (prioFilterGroup) {
      prioFilterGroup.querySelectorAll("[data-pk-priority-filter]").forEach(function (btn) {
        const val = btn.getAttribute("data-pk-priority-filter") || "all";
        btn.setAttribute("aria-pressed", val === activePriority ? "true" : "false");
        if (val === "all") btn.textContent = "すべて (" + allItems.length + ")";
        else if (val === "重点") btn.textContent = "重点のみ (" + prioCounts["重点"] + ")";
        else if (val === "通常") btn.textContent = "通常 (" + prioCounts["通常"] + ")";
        else if (val === "対象外") btn.textContent = "対象外 (" + prioCounts["対象外"] + ")";
      });
    }

    const filteredItems = allItems.filter(function (item) {
      if (isPriorityFiltering && (!item || item.priority !== activePriority)) {
        return false;
      }
      if (!isSearching) return true;
      const kwText = Array.isArray(item && item.keywords)
        ? item.keywords.map(normalizeText).join(" ")
        : "";
      const haystack = normalizeText(item && item.name) + " " + kwText;
      return tokens.every(function (t) { return haystack.indexOf(t) !== -1; });
    });

    const grouped = {};
    categoryOrder.forEach(function (cat) {
      grouped[cat] = [];
    });
    filteredItems.forEach(function (item) {
      const cats = Array.isArray(item && item.categories) ? item.categories : [];
      cats.forEach(function (cat) {
        if (Object.prototype.hasOwnProperty.call(grouped, cat)) {
          grouped[cat].push(item);
        }
      });
    });

    // Stable sort within each category: 重点 -> 通常 -> 対象外
    categoryOrder.forEach(function (cat) {
      grouped[cat] = grouped[cat]
        .map(function (it, idx) { return { it: it, idx: idx }; })
        .sort(function (a, b) {
          const ra = Object.prototype.hasOwnProperty.call(PRODUCT_PRIORITY_RANK, a.it && a.it.priority)
            ? PRODUCT_PRIORITY_RANK[a.it.priority]
            : 9;
          const rb = Object.prototype.hasOwnProperty.call(PRODUCT_PRIORITY_RANK, b.it && b.it.priority)
            ? PRODUCT_PRIORITY_RANK[b.it.priority]
            : 9;
          if (ra !== rb) return ra - rb;
          return a.idx - b.idx;
        })
        .map(function (pair) { return pair.it; });
    });

    const visibleCategories = categoryOrder.filter(function (cat) {
      return grouped[cat].length > 0;
    });

    if (countEl) {
      countEl.textContent = String(allItems.length) + "件";
    }
    if (metaEl) {
      metaEl.textContent =
        "更新日: " + (data.updatedAt || "未確認") +
        " ／ 全" + allItems.length + "件（" + categoryOrder.length +
        "分類・重点 " + prioCounts["重点"] + "件 / 通常 " + prioCounts["通常"] + "件 / 対象外 " + prioCounts["対象外"] + "件）";
    }
    if (resultMetaEl) {
      resultMetaEl.textContent = shouldOpen
        ? "絞り込み結果: " + filteredItems.length + "件 / 全" + allItems.length + "件（該当 " + visibleCategories.length + "分類" + (isPriorityFiltering ? "・優先度: " + activePriority : "") + "）"
        : "全" + allItems.length + "件（" + visibleCategories.length + "分類・分類をタップして展開）";
    }

    if (filteredItems.length === 0) {
      bodyEl.innerHTML =
        '<div class="empty-state" id="maint-pk-empty">' +
          '<p>条件に一致する商材・キーワードがありません。</p>' +
        '</div>';
      return;
    }

    bodyEl.innerHTML =
      '<div class="pk-category-stack">' +
      visibleCategories.map(function (cat) {
        const catItems = grouped[cat];
        const catFocusCount = catItems.filter(function (it) { return it && it.priority === "重点"; }).length;
        const focusCatBadgeHtml = catFocusCount > 0
          ? '<span class="badge badge-urgent pk-category-focus-badge" data-pk-cat-focus-count="' + escapeHtml(String(catFocusCount)) + '">重点 ' + escapeHtml(String(catFocusCount)) + '件</span>'
          : "";
        const countLabel = shouldOpen
          ? catItems.length + "件 / 全" + totalByCategory[cat] + "件"
          : catItems.length + "件";
        const itemsHtml = catItems.map(function (item) {
          const isOfficial = item && item.officialListed === true;
          const officialBadge = isOfficial
            ? '<span class="badge badge-ok" data-pk-official="true">公式掲載</span>'
            : '<span class="badge badge-neutral" data-pk-official="false">公式未掲載</span>';
          const prioKey = item && typeof item.priority === "string" ? item.priority : "";
          const prioMeta = PRODUCT_PRIORITY_META[prioKey] || { label: prioKey || "未設定", cls: "badge-neutral" };
          const prioBadge = '<span class="badge ' + escapeHtml(prioMeta.cls) + '" data-pk-priority="' + escapeHtml(prioKey) + '">' + escapeHtml(prioMeta.label) + '</span>';
          const itemCls = prioKey === "重点"
            ? "pk-item pk-item-focus"
            : (prioKey === "対象外" ? "pk-item pk-item-excluded" : "pk-item");
          const kws = Array.isArray(item && item.keywords) ? item.keywords : [];
          const kwHtml = kws.length > 0
            ? kws.map(function (kw) {
                return '<span class="tag pk-keyword-tag">' + escapeHtml(kw) + '</span>';
              }).join("")
            : '<span class="muted-text">キーワード未登録</span>';
          return '<li class="' + itemCls + '" data-pk-id="' + escapeHtml((item && item.id) || "") + '" data-pk-item-priority="' + escapeHtml(prioKey) + '">' +
            '<div class="pk-item-head">' +
              '<span class="pk-item-name">' + escapeHtml((item && item.name) || "業務名未記載") + '</span>' +
              '<div class="badge-row pk-item-badges">' + officialBadge + prioBadge + '</div>' +
            '</div>' +
            '<div class="pk-keywords-row">' + kwHtml + '</div>' +
          '</li>';
        }).join("");

        return '<details class="disclosure pk-category-disclosure" data-pk-category="' + escapeHtml(cat) + '"' + (shouldOpen ? " open" : "") + '>' +
          '<summary class="pk-category-summary">' +
            '<span class="pk-category-title">' + escapeHtml(cat) + '</span>' +
            '<span class="pk-category-badges">' + focusCatBadgeHtml + '<span class="meta-pill pk-category-count">' + escapeHtml(countLabel) + '</span></span>' +
          '</summary>' +
          '<div class="disclosure-body">' +
            '<ul class="pk-item-list">' + itemsHtml + '</ul>' +
          '</div>' +
        '</details>';
      }).join("") +
      '</div>';
  }

  function renderMaintenance() {
    const layersMeta = document.getElementById("maint-layers-meta");
    const layersTable = document.getElementById("maint-layers-table");
    const statusBox = document.getElementById("maint-council-status");
    const covTable = document.getElementById("maint-coverage-table");
    const notesCountEl = document.getElementById("maint-notes-count");
    const actBadgeEl = document.getElementById("maint-activity-badge");
    if (actBadgeEl) {
      actBadgeEl.textContent = CITY_ORDER.length + "自治体 × " + ACTIVITY_LAYER_DEFS.length + "レイヤー";
    }

    const manifest = state.data.manifest;
    const mLayers = (manifest && manifest.layers) || {};

    if (layersMeta) {
      layersMeta.textContent = manifest
        ? "manifest version: " + (manifest.version || "不明") + " / 生成日: " + (manifest.generatedAt || "不明")
        : "manifest.json が読み込まれていません";
    }

    if (layersTable) {
      const rows = [
        { key: "plans", label: "計画・施政方針", dataKey: "plans" },
        { key: "budgets", label: "予算", dataKey: "budgets" },
        { key: "bids", label: "入札", dataKey: "bids" },
        { key: "proposals", label: "営業仮説", dataKey: "proposals" },
        { key: "council", label: "議会 (index)", dataKey: "councilIndex" }
      ];

      layersTable.innerHTML =
        '<table class="data-table">' +
          '<thead><tr>' +
            '<th>レイヤー</th><th>更新日</th><th>更新頻度</th><th class="num">manifest件数</th><th class="num">実読込件数</th><th>照合</th>' +
          '</tr></thead>' +
          '<tbody>' +
          rows.map(function (r) {
            const m = mLayers[r.key];
            const d = state.data[r.dataKey];
            const err = state.loadErrors[r.dataKey];
            const actual = d && Array.isArray(d.items) ? d.items.length : null;
            const declared = m && typeof m.count === "number" ? m.count : null;
            let statusBadge = '<span class="badge badge-unknown">未確認</span>';
            if (err) {
              statusBadge = '<span class="badge badge-fail">読込失敗</span>';
            } else if (actual !== null && declared !== null) {
              statusBadge = actual === declared
                ? '<span class="badge badge-ok">一致 (OK)</span>'
                : '<span class="badge badge-fail">不一致 (NG)</span>';
            }
            return '<tr>' +
              '<td><strong>' + escapeHtml(r.label) + '</strong></td>' +
              '<td>' + escapeHtml(m && m.updatedAt || "未確認") + '</td>' +
              '<td>' + escapeHtml(m && m.frequency || "未確認") + '</td>' +
              '<td class="num">' + escapeHtml(declared !== null ? String(declared) : "-") + '</td>' +
              '<td class="num">' + escapeHtml(actual !== null ? String(actual) : "-") + '</td>' +
              '<td>' + statusBadge + '</td>' +
            '</tr>';
          }).join("") +
          '</tbody>' +
        '</table>';
    }

    renderMaintenancePatrolSummary();

    // Council coverage matrix
    const councilItems = (state.data.councilIndex && state.data.councilIndex.items) || [];
    const cStat = countCouncilStatuses(councilItems);

    if (statusBox) {
      const mByStatus = (manifest && manifest.layers && manifest.layers.council && manifest.layers.council.byStatus) || null;
      let diffNoticeHtml = "";
      if (cStat.withdrawn > 0) {
        const wdParts = [];
        if (cStat.withdrawnByRawStatus.provisional > 0) wdParts.push("provisional " + cStat.withdrawnByRawStatus.provisional + "件");
        if (cStat.withdrawnByRawStatus.unknown > 0) wdParts.push("unknown " + cStat.withdrawnByRawStatus.unknown + "件");
        if (cStat.withdrawnByRawStatus.confirmed > 0) wdParts.push("confirmed " + cStat.withdrawnByRawStatus.confirmed + "件");
        const manifestSummary = mByStatus
          ? "manifest.json の byStatus（元 status 値そのまま）は confirmed " + (mByStatus.confirmed || 0) + "件・provisional " + (mByStatus.provisional || 0) + "件・unknown " + (mByStatus.unknown || 0) + "件です。"
          : "";
        diffNoticeHtml =
          '<div class="notice-card mt-12" id="maint-manifest-diff-note">' +
            '<p class="notice-title">manifest.json との集計差異について（取り下げ分離）</p>' +
            '<p class="notice-note">' +
              escapeHtml(manifestSummary) +
              '画面集計では <code>closed === "withdrawn"</code>（答弁なし・取り下げ等）の <strong>' + escapeHtml(String(cStat.withdrawn)) + '件</strong>' +
              (wdParts.length ? '（元 status 内訳: ' + escapeHtml(wdParts.join("・")) + '）' : '') +
              'を未確認カウントから分離しているため、表示上の未確認件数（provisional ' + escapeHtml(String(cStat.provisional)) + '件・unknown ' + escapeHtml(String(cStat.unknown)) + '件）と manifest の byStatus 値に差が生じます（総件数 ' + escapeHtml(String(cStat.total)) + '件は一致）。' +
            '</p>' +
          '</div>';
      }

      statusBox.innerHTML =
        '<div class="badge-row">' +
          '<span class="badge badge-info">合計: ' + escapeHtml(String(cStat.total)) + '件</span>' +
          '<span class="badge badge-confirmed">confirmed (答弁確認済): ' + escapeHtml(String(cStat.confirmed)) + '件 (' + escapeHtml(formatPercent(cStat.confirmed, cStat.total)) + ')</span>' +
          '<span class="badge badge-provisional">provisional (質問まで・未確認): ' + escapeHtml(String(cStat.provisional)) + '件 (' + escapeHtml(formatPercent(cStat.provisional, cStat.total)) + ')</span>' +
          '<span class="badge badge-unknown">unknown (題名まで・未確認): ' + escapeHtml(String(cStat.unknown)) + '件 (' + escapeHtml(formatPercent(cStat.unknown, cStat.total)) + ')</span>' +
          '<span class="badge badge-closed">答弁なし（取り下げ等）: ' + escapeHtml(String(cStat.withdrawn)) + '件 (' + escapeHtml(formatPercent(cStat.withdrawn, cStat.total)) + ')</span>' +
        '</div>' +
        diffNoticeHtml;
    }

    if (covTable) {
      const sessionSet = new Set();
      councilItems.forEach(function (it) {
        if (it.sessionKey) sessionSet.add(it.sessionKey);
      });
      const sessions = Array.from(sessionSet).sort();

      const matrix = {};
      const statusByCity = {};
      CITY_ORDER.forEach(function (c) {
        matrix[c.cityId] = {};
        statusByCity[c.cityId] = { total: 0, confirmed: 0, provisional: 0, unknown: 0, withdrawn: 0 };
      });

      const sessionTotals = {};
      sessions.forEach(function (s) { sessionTotals[s] = 0; });

      councilItems.forEach(function (it) {
        if (!matrix[it.cityId]) {
          matrix[it.cityId] = {};
          statusByCity[it.cityId] = { total: 0, confirmed: 0, provisional: 0, unknown: 0, withdrawn: 0 };
        }
        const sk = it.sessionKey || "不明";
        matrix[it.cityId][sk] = (matrix[it.cityId][sk] || 0) + 1;
        sessionTotals[sk] = (sessionTotals[sk] || 0) + 1;
        statusByCity[it.cityId].total += 1;
        if (isWithdrawnCouncil(it)) statusByCity[it.cityId].withdrawn += 1;
        else if (it.status === "confirmed") statusByCity[it.cityId].confirmed += 1;
        else if (it.status === "provisional") statusByCity[it.cityId].provisional += 1;
        else if (it.status === "unknown") statusByCity[it.cityId].unknown += 1;
      });

      covTable.innerHTML =
        '<table class="data-table">' +
          '<thead><tr>' +
            '<th>自治体</th>' +
            sessions.map(function (s) { return '<th class="num">' + escapeHtml(s) + '</th>'; }).join("") +
            '<th class="num">計</th>' +
            '<th class="num">確認済</th>' +
            '<th class="num">取下等</th>' +
            '<th class="num">確認率</th>' +
          '</tr></thead>' +
          '<tbody>' +
          CITY_ORDER.map(function (c) {
            const st = statusByCity[c.cityId];
            return '<tr>' +
              '<td><strong>' + escapeHtml(getCityName(c.cityId)) + '</strong></td>' +
              sessions.map(function (s) {
                return '<td class="num">' + escapeHtml(String(matrix[c.cityId][s] || 0)) + '</td>';
              }).join("") +
              '<td class="num"><strong>' + escapeHtml(String(st.total)) + '</strong></td>' +
              '<td class="num">' + escapeHtml(String(st.confirmed)) + '</td>' +
              '<td class="num">' + escapeHtml(String(st.withdrawn)) + '</td>' +
              '<td class="num">' + escapeHtml(formatPercent(st.confirmed, st.total)) + '</td>' +
            '</tr>';
          }).join("") +
          '<tr class="total-row">' +
            '<td>合計</td>' +
            sessions.map(function (s) {
              return '<td class="num">' + escapeHtml(String(sessionTotals[s] || 0)) + '</td>';
            }).join("") +
            '<td class="num">' + escapeHtml(String(cStat.total)) + '</td>' +
            '<td class="num">' + escapeHtml(String(cStat.confirmed)) + '</td>' +
            '<td class="num">' + escapeHtml(String(cStat.withdrawn)) + '</td>' +
            '<td class="num">' + escapeHtml(formatPercent(cStat.confirmed, cStat.total)) + '</td>' +
          '</tr>' +
          '</tbody>' +
        '</table>';
    }

    if (notesCountEl) {
      notesCountEl.textContent = countSavedNotes() + "件保存済";
    }

    renderOfflineSaveUi();
    renderImportConfirmUi();
    renderImportUndoBox();

    renderProductKeywordsSection();
    if (state.productKeywords.status === "idle") {
      loadProductKeywords(false);
    }
    if (!state.data.ledger && state.ledgerLoad.status === "idle") {
      loadCollectionLedger(false);
    }

    // Source URL specificity summary across all layers
    renderMaintenanceSpecificity();
  }

  /* ==========================================================================
     12b. View 7: Update Activity (#activity - 点検タブから遷移)
     ========================================================================== */
  function parseIsoDateUtc(val) {
    if (typeof val !== "string" || val.length < 10) return null;
    const iso = val.slice(0, 10);
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return { y: y, m: mo, d: d, ms: dt.getTime(), iso: iso };
  }

  function formatUtcMsIso(ms) {
    const dt = new Date(ms);
    if (Number.isNaN(dt.getTime())) return null;
    return String(dt.getUTCFullYear()).padStart(4, "0") + "-" +
      String(dt.getUTCMonth() + 1).padStart(2, "0") + "-" +
      String(dt.getUTCDate()).padStart(2, "0");
  }

  function addDaysIso(isoStr, days) {
    const parsed = parseIsoDateUtc(isoStr);
    if (!parsed || typeof days !== "number" || !Number.isFinite(days)) return null;
    return formatUtcMsIso(parsed.ms + Math.trunc(days) * ACTIVITY_DAY_MS);
  }

  function diffDaysIso(laterIso, earlierIso) {
    const a = parseIsoDateUtc(laterIso);
    const b = parseIsoDateUtc(earlierIso);
    if (!a || !b) return null;
    return Math.round((a.ms - b.ms) / ACTIVITY_DAY_MS);
  }

  function getActivityTodayIso() {
    if (typeof window !== "undefined" && typeof window.__ACTIVITY_TODAY_OVERRIDE__ === "string") {
      const ov = parseIsoDateUtc(window.__ACTIVITY_TODAY_OVERRIDE__);
      if (ov) return ov.iso;
    }
    const now = new Date();
    return String(now.getFullYear()).padStart(4, "0") + "-" +
      String(now.getMonth() + 1).padStart(2, "0") + "-" +
      String(now.getDate()).padStart(2, "0");
  }

  function parseMonthDayTuple(mdStr) {
    if (typeof mdStr !== "string" || mdStr.length !== 5 || mdStr.charAt(2) !== "-") return null;
    const mo = Number(mdStr.slice(0, 2));
    const d = Number(mdStr.slice(3, 5));
    if (!Number.isInteger(mo) || !Number.isInteger(d)) return null;
    const probe = new Date(Date.UTC(2024, mo - 1, d));
    if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
    return [mo, d];
  }

  function buildHolidaySpansMs(win, yearMin, yearMax) {
    const s = parseMonthDayTuple(win && win.monthDayStart);
    const e = parseMonthDayTuple(win && win.monthDayEnd);
    if (!s || !e) return [];
    const spans = [];
    const sameYear = s[0] < e[0] || (s[0] === e[0] && s[1] <= e[1]);
    if (sameYear) {
      for (let y = yearMin; y <= yearMax; y += 1) {
        spans.push([Date.UTC(y, s[0] - 1, s[1]), Date.UTC(y, e[0] - 1, e[1])]);
      }
    } else {
      for (let y = yearMin - 1; y <= yearMax; y += 1) {
        spans.push([Date.UTC(y, s[0] - 1, s[1]), Date.UTC(y + 1, e[0] - 1, e[1])]);
      }
    }
    return spans;
  }

  function holidayShiftDaysForInterval(startIso, rawDueIso, holidayWindows) {
    const windows = Array.isArray(holidayWindows) ? holidayWindows : ACTIVITY_HOLIDAY_WINDOWS;
    const start = parseIsoDateUtc(startIso);
    const rawDue = parseIsoDateUtc(rawDueIso);
    if (!windows.length || !start || !rawDue || rawDue.ms <= start.ms) return 0;
    const intervalStartMs = start.ms + ACTIVITY_DAY_MS;
    const intervalStartYear = new Date(intervalStartMs).getUTCFullYear();
    let totalShift = 0;
    windows.forEach(function (w) {
      if (!w || typeof w !== "object" || w.enabled === false) return;
      const sd = w.shiftDays;
      if (typeof sd !== "number" || !Number.isInteger(sd) || sd <= 0) return;
      const spans = buildHolidaySpansMs(w, intervalStartYear, rawDue.y);
      spans.forEach(function (span) {
        if (Math.max(intervalStartMs, span[0]) <= Math.min(rawDue.ms, span[1])) {
          totalShift += sd;
        }
      });
    });
    return totalShift;
  }

  function shiftDateIfInHolidayWindow(targetIso, holidayWindows) {
    const windows = Array.isArray(holidayWindows) ? holidayWindows : ACTIVITY_HOLIDAY_WINDOWS;
    const target = parseIsoDateUtc(targetIso);
    if (!windows.length || !target) return target ? target.iso : null;
    for (let i = 0; i < windows.length; i += 1) {
      const w = windows[i];
      if (!w || typeof w !== "object" || w.enabled === false) continue;
      const sd = w.shiftDays;
      if (typeof sd !== "number" || !Number.isInteger(sd) || sd <= 0) continue;
      const spans = buildHolidaySpansMs(w, target.y, target.y);
      for (let j = 0; j < spans.length; j += 1) {
        if (spans[j][0] <= target.ms && target.ms <= spans[j][1]) {
          return formatUtcMsIso(target.ms + sd * ACTIVITY_DAY_MS);
        }
      }
    }
    return target.iso;
  }

  function classifyActivityAlert(opts) {
    const hasCheckDate = Boolean(opts && opts.lastCheckedAt);
    const hasDueDate = Boolean(opts && opts.effectiveDueDate);
    const daysRemaining = opts && typeof opts.daysRemaining === "number" ? opts.daysRemaining : null;
    const cadenceDays = opts && typeof opts.cadenceDays === "number" && opts.cadenceDays > 0 ? opts.cadenceDays : null;

    if (!hasCheckDate && !hasDueDate) return "unknown";
    if (hasDueDate && daysRemaining !== null) {
      if (daysRemaining < 0) return "overdue";
      const ratioThreshold = cadenceDays !== null ? cadenceDays * 0.2 : 0;
      if (daysRemaining <= 7 || (ratioThreshold > 0 && daysRemaining <= ratioThreshold)) {
        return "approaching";
      }
      return "ok";
    }
    return hasCheckDate ? "ok" : "unknown";
  }

  function buildActivityRowForCityLayer(cityObj, layerDef, todayIso, ctx) {
    const cityId = cityObj.cityId;
    const cityName = getCityName(cityId);
    const layerKey = layerDef.key;
    const ledger = ctx.ledger;
    const ledgerLayers = (ledger && ledger.layers && typeof ledger.layers === "object") ? ledger.layers : {};
    const ledgerLayerObj = ledgerLayers[layerKey] && typeof ledgerLayers[layerKey] === "object" ? ledgerLayers[layerKey] : null;

    let lastCheckedAt = null;
    let rawNextCheckAt = null;
    let effectiveDueDate = null;
    let cadenceDays = null;
    let holidayShiftDays = 0;
    let effectiveCadenceDays = null;
    let dueNoneLabel = "";
    let bidsUnverifiedCount = null;
    let bidsTotalCount = null;
    const notes = [];

    if (layerKey === "council") {
      const ledgerCad = ledgerLayerObj && typeof ledgerLayerObj.cadenceDays === "number" && ledgerLayerObj.cadenceDays > 0
        ? ledgerLayerObj.cadenceDays
        : null;
      cadenceDays = ledgerCad;
      const cityCells = ctx.councilCellsByCity.get(cityId) || [];
      if (cityCells.length > 0) {
        const checkedDates = cityCells
          .map(function (c) { const p = parseIsoDateUtc(c && c.lastCheckedAt); return p ? p.iso : null; })
          .filter(Boolean)
          .sort();
        if (checkedDates.length > 0) {
          lastCheckedAt = checkedDates[checkedDates.length - 1];
        }
        const nextDates = cityCells
          .map(function (c) { const p = parseIsoDateUtc(c && c.nextCheckAt); return p ? p.iso : null; })
          .filter(Boolean)
          .sort();
        if (nextDates.length > 0) {
          rawNextCheckAt = nextDates[0];
          effectiveDueDate = shiftDateIfInHolidayWindow(rawNextCheckAt, ACTIVITY_HOLIDAY_WINDOWS);
          if (effectiveDueDate && effectiveDueDate !== rawNextCheckAt) {
            holidayShiftDays = diffDaysIso(effectiveDueDate, rawNextCheckAt) || 0;
          }
        } else {
          dueNoneLabel = "予定なし";
        }
        const fetchErrCnt = cityCells.filter(function (c) { return c && c.state === "fetch_error"; }).length;
        const pendingCnt = cityCells.filter(function (c) {
          return c && (c.state === "partial" || c.state === "pending_publication" || c.state === "not_attempted");
        }).length;
        if (fetchErrCnt > 0) {
          notes.push("取得エラー " + fetchErrCnt + "会期");
        }
        if (pendingCnt > 0) {
          notes.push("再確認待ち " + pendingCnt + "/" + cityCells.length + "会期");
        } else if (fetchErrCnt === 0) {
          notes.push("全" + cityCells.length + "会期確認済");
        }
        if (cadenceDays) {
          notes.push("基準" + cadenceDays + "日（収集台帳）");
        }
      } else {
        notes.push(state.ledgerLoad.status === "loading" ? "収集台帳を読込中" : "収集台帳の自治体セル未取得");
      }
    } else if (layerKey === "bids") {
      cadenceDays = (ledgerLayerObj && typeof ledgerLayerObj.cadenceDays === "number" && ledgerLayerObj.cadenceDays > 0)
        ? ledgerLayerObj.cadenceDays
        : ACTIVITY_DEFAULT_CADENCE_DAYS.bids;
      const bidsData = state.data.bids;
      const rawCheck =
        (ledgerLayerObj && (ledgerLayerObj.reconciledAt || ledgerLayerObj.updatedAt)) ||
        (bidsData && (bidsData.reconciledAt || bidsData.updatedAt)) ||
        null;
      const parsedCheck = parseIsoDateUtc(rawCheck);
      lastCheckedAt = parsedCheck ? parsedCheck.iso : null;
      const cityBidLedger = ctx.bidsLedgerByCity.get(cityId) || null;
      const cityBids = ctx.bidsByCity.get(cityId) || [];
      bidsTotalCount = cityBids.length;
      bidsUnverifiedCount = cityBids.filter(function (b) {
        return b && b.verificationStatus === "UNVERIFIED";
      }).length;
      let latestOpen = cityBidLedger && cityBidLedger.latestOpenDate ? cityBidLedger.latestOpenDate : null;
      if (!latestOpen && cityBids.length > 0) {
        latestOpen = cityBids[0] && cityBids[0].openDate ? cityBids[0].openDate : null;
      }
      if (lastCheckedAt) {
        const rawDue = addDaysIso(lastCheckedAt, cadenceDays);
        rawNextCheckAt = rawDue;
        holidayShiftDays = holidayShiftDaysForInterval(lastCheckedAt, rawDue, ACTIVITY_HOLIDAY_WINDOWS);
        effectiveCadenceDays = cadenceDays + holidayShiftDays;
        effectiveDueDate = addDaysIso(lastCheckedAt, effectiveCadenceDays);
      }
      notes.push("全自治体共通照合日" + (latestOpen ? "／最新開札 " + latestOpen : ""));
      if (bidsTotalCount > 0) {
        if (bidsUnverifiedCount > 0) {
          notes.push("未照合 " + bidsUnverifiedCount + "/" + bidsTotalCount + "件");
        } else {
          notes.push("未照合 0/" + bidsTotalCount + "件（全件照合済）");
        }
      } else {
        notes.push("未照合 0/0件（対象案件なし）");
      }
    } else if (layerKey === "budgets") {
      cadenceDays = (ledgerLayerObj && typeof ledgerLayerObj.cadenceDays === "number" && ledgerLayerObj.cadenceDays > 0)
        ? ledgerLayerObj.cadenceDays
        : ACTIVITY_DEFAULT_CADENCE_DAYS.budgets;
      const budgetObj = ctx.budgetsByCity.get(cityId) || null;
      const ledgerBudgetCity = ctx.budgetsLedgerByCity.get(cityId) || null;
      const rawCheck =
        (budgetObj && budgetObj.updatedAt) ||
        (ledgerBudgetCity && ledgerBudgetCity.lastCheckedAt) ||
        null;
      const parsedCheck = parseIsoDateUtc(rawCheck);
      lastCheckedAt = parsedCheck ? parsedCheck.iso : null;
      if (lastCheckedAt) {
        const rawDue = addDaysIso(lastCheckedAt, cadenceDays);
        rawNextCheckAt = rawDue;
        holidayShiftDays = holidayShiftDaysForInterval(lastCheckedAt, rawDue, ACTIVITY_HOLIDAY_WINDOWS);
        effectiveCadenceDays = cadenceDays + holidayShiftDays;
        effectiveDueDate = addDaysIso(lastCheckedAt, effectiveCadenceDays);
      }
      if (budgetObj && budgetObj.status && BUDGET_STATUS_META[budgetObj.status]) {
        notes.push("資料状況: " + BUDGET_STATUS_META[budgetObj.status].label);
      }
    } else if (layerKey === "plans") {
      cadenceDays = (ledgerLayerObj && typeof ledgerLayerObj.cadenceDays === "number" && ledgerLayerObj.cadenceDays > 0)
        ? ledgerLayerObj.cadenceDays
        : ACTIVITY_DEFAULT_CADENCE_DAYS.plans;
      const planObj = ctx.plansByCity.get(cityId) || null;
      const ledgerPlanCity = ctx.plansLedgerByCity.get(cityId) || null;
      const secDates = [];
      if (planObj && typeof planObj === "object") {
        ACTIVITY_PLAN_SECTIONS.forEach(function (sk) {
          const sec = planObj[sk];
          if (sec && typeof sec === "object" && sec.retrievedAt) {
            const p = parseIsoDateUtc(sec.retrievedAt);
            if (p) secDates.push(p.iso);
          }
        });
      }
      secDates.sort();
      let newestSecDate = null;
      if (secDates.length > 0) {
        lastCheckedAt = secDates[0];
        newestSecDate = secDates[secDates.length - 1];
      } else if (ledgerPlanCity && ledgerPlanCity.oldestRetrievedAt) {
        const pOld = parseIsoDateUtc(ledgerPlanCity.oldestRetrievedAt);
        const pNew = parseIsoDateUtc(ledgerPlanCity.newestRetrievedAt);
        lastCheckedAt = pOld ? pOld.iso : null;
        newestSecDate = pNew ? pNew.iso : null;
      }
      if (lastCheckedAt) {
        const rawDue = addDaysIso(lastCheckedAt, cadenceDays);
        rawNextCheckAt = rawDue;
        holidayShiftDays = holidayShiftDaysForInterval(lastCheckedAt, rawDue, ACTIVITY_HOLIDAY_WINDOWS);
        effectiveCadenceDays = cadenceDays + holidayShiftDays;
        effectiveDueDate = addDaysIso(lastCheckedAt, effectiveCadenceDays);
      }
      if (lastCheckedAt && newestSecDate && newestSecDate !== lastCheckedAt) {
        notes.push("最古セクション基準（最新確認 " + newestSecDate + "）");
      } else if (secDates.length > 0) {
        notes.push("計画" + secDates.length + "区分確認済");
      }
    } else if (layerKey === "proposals") {
      cadenceDays = (ledgerLayerObj && typeof ledgerLayerObj.cadenceDays === "number" && ledgerLayerObj.cadenceDays > 0)
        ? ledgerLayerObj.cadenceDays
        : ACTIVITY_DEFAULT_CADENCE_DAYS.proposals;
      const cityProps = ctx.proposalsByCity.get(cityId) || [];
      const verifiedDates = [];
      let missingVerCount = 0;
      cityProps.forEach(function (p) {
        const parsed = parseIsoDateUtc(p && p.lastVerifiedAt);
        if (parsed) verifiedDates.push(parsed.iso);
        else missingVerCount += 1;
      });
      verifiedDates.sort();
      if (verifiedDates.length > 0) {
        lastCheckedAt = verifiedDates[0];
        const newestPropDate = verifiedDates[verifiedDates.length - 1];
        const rawDue = addDaysIso(lastCheckedAt, cadenceDays);
        rawNextCheckAt = rawDue;
        holidayShiftDays = holidayShiftDaysForInterval(lastCheckedAt, rawDue, ACTIVITY_HOLIDAY_WINDOWS);
        effectiveCadenceDays = cadenceDays + holidayShiftDays;
        effectiveDueDate = addDaysIso(lastCheckedAt, effectiveCadenceDays);
        if (newestPropDate !== lastCheckedAt) {
          notes.push("最古仮説基準（最新 " + newestPropDate + "／計" + cityProps.length + "件）");
        } else {
          notes.push("仮説 " + cityProps.length + "件");
        }
        if (missingVerCount > 0) {
          notes.push("確認日未記載 " + missingVerCount + "件");
        }
      } else if (cityProps.length > 0) {
        notes.push("仮説 " + cityProps.length + "件（確認日未記載）");
      } else {
        notes.push("該当自治体の仮説なし");
      }
    }

    const ageDays = lastCheckedAt ? diffDaysIso(todayIso, lastCheckedAt) : null;
    const daysRemaining = effectiveDueDate ? diffDaysIso(effectiveDueDate, todayIso) : null;
    const alert = classifyActivityAlert({
      lastCheckedAt: lastCheckedAt,
      effectiveDueDate: effectiveDueDate,
      daysRemaining: daysRemaining,
      cadenceDays: cadenceDays
    });

    if (holidayShiftDays > 0) {
      notes.push("年末年始+" + holidayShiftDays + "日反映");
    }

    return {
      cityId: cityId,
      cityName: cityName,
      cityIndex: ctx.cityOrderIndex.get(cityId) || 0,
      layerKey: layerKey,
      layerLabel: layerDef.label,
      layerIndex: ctx.layerOrderIndex.get(layerKey) || 0,
      lastCheckedAt: lastCheckedAt,
      ageDays: ageDays,
      cadenceDays: cadenceDays,
      holidayShiftDays: holidayShiftDays,
      effectiveCadenceDays: effectiveCadenceDays,
      rawNextCheckAt: rawNextCheckAt,
      effectiveDueDate: effectiveDueDate,
      daysRemaining: daysRemaining,
      dueNoneLabel: dueNoneLabel,
      alert: alert,
      note: notes.join("・"),
      bidsUnverifiedCount: bidsUnverifiedCount,
      bidsTotalCount: bidsTotalCount
    };
  }

  function buildActivityRows(todayIso) {
    const today = parseIsoDateUtc(todayIso) ? todayIso.slice(0, 10) : getActivityTodayIso();
    const ledger = state.data.ledger;
    const ledgerLayers = (ledger && ledger.layers && typeof ledger.layers === "object") ? ledger.layers : {};

    const councilCellsByCity = new Map();
    if (ledger && Array.isArray(ledger.cells)) {
      ledger.cells.forEach(function (cell) {
        if (!cell || !cell.cityId) return;
        if (!councilCellsByCity.has(cell.cityId)) councilCellsByCity.set(cell.cityId, []);
        councilCellsByCity.get(cell.cityId).push(cell);
      });
    }

    const bidsLedgerByCity = new Map();
    if (ledgerLayers.bids && Array.isArray(ledgerLayers.bids.byCity)) {
      ledgerLayers.bids.byCity.forEach(function (c) {
        if (c && c.cityId) bidsLedgerByCity.set(c.cityId, c);
      });
    }

    const budgetsLedgerByCity = new Map();
    if (ledgerLayers.budgets && Array.isArray(ledgerLayers.budgets.byCity)) {
      ledgerLayers.budgets.byCity.forEach(function (c) {
        if (c && c.cityId) budgetsLedgerByCity.set(c.cityId, c);
      });
    }

    const plansLedgerByCity = new Map();
    if (ledgerLayers.plans && Array.isArray(ledgerLayers.plans.byCity)) {
      ledgerLayers.plans.byCity.forEach(function (c) {
        if (c && c.cityId) plansLedgerByCity.set(c.cityId, c);
      });
    }

    const budgetsByCity = new Map();
    ((state.data.budgets && state.data.budgets.items) || []).forEach(function (b) {
      if (b && b.cityId) budgetsByCity.set(b.cityId, b);
    });

    const plansByCity = new Map();
    ((state.data.plans && state.data.plans.items) || []).forEach(function (p) {
      if (p && p.cityId) plansByCity.set(p.cityId, p);
    });

    const proposalsByCity = new Map();
    ((state.data.proposals && state.data.proposals.items) || []).forEach(function (p) {
      if (!p || !p.cityId) return;
      if (!proposalsByCity.has(p.cityId)) proposalsByCity.set(p.cityId, []);
      proposalsByCity.get(p.cityId).push(p);
    });

    const cityOrderIndex = new Map();
    CITY_ORDER.forEach(function (c, idx) { cityOrderIndex.set(c.cityId, idx); });
    const layerOrderIndex = new Map();
    ACTIVITY_LAYER_DEFS.forEach(function (l, idx) { layerOrderIndex.set(l.key, idx); });

    const ctx = {
      ledger: ledger,
      councilCellsByCity: councilCellsByCity,
      bidsLedgerByCity: bidsLedgerByCity,
      budgetsLedgerByCity: budgetsLedgerByCity,
      plansLedgerByCity: plansLedgerByCity,
      bidsByCity: state.searchCache.bidsByCity || new Map(),
      budgetsByCity: budgetsByCity,
      plansByCity: plansByCity,
      proposalsByCity: proposalsByCity,
      cityOrderIndex: cityOrderIndex,
      layerOrderIndex: layerOrderIndex
    };

    const rows = [];
    CITY_ORDER.forEach(function (c) {
      ACTIVITY_LAYER_DEFS.forEach(function (ldef) {
        rows.push(buildActivityRowForCityLayer(c, ldef, today, ctx));
      });
    });
    return { todayIso: today, rows: rows };
  }

  function normalizeActivitySortMode(sortMode) {
    if (sortMode === "oldest" || sortMode === "city" || sortMode === "priority") {
      return sortMode;
    }
    return ACTIVITY_SORT_DEFAULT;
  }

  function sortActivityRows(rows, sortMode) {
    const mode = normalizeActivitySortMode(sortMode);
    return rows.slice().sort(function (a, b) {
      if (mode === "city") {
        if (a.cityIndex !== b.cityIndex) return a.cityIndex - b.cityIndex;
        return a.layerIndex - b.layerIndex;
      }
      const aRank = (ACTIVITY_ALERT_META[a.alert] || ACTIVITY_ALERT_META.unknown).rank;
      const bRank = (ACTIVITY_ALERT_META[b.alert] || ACTIVITY_ALERT_META.unknown).rank;
      const aHasAge = typeof a.ageDays === "number" && Number.isFinite(a.ageDays);
      const bHasAge = typeof b.ageDays === "number" && Number.isFinite(b.ageDays);
      if (mode === "priority") {
        // Default "priority" (要対応順): overdue -> approaching -> unknown -> ok,
        // within same alert: ageDays descending (unknown age at bottom of bucket)
        if (aRank !== bRank) return aRank - bRank;
        if (aHasAge && !bHasAge) return -1;
        if (!aHasAge && bHasAge) return 1;
        if (aHasAge && bHasAge && a.ageDays !== b.ageDays) {
          return b.ageDays - a.ageDays;
        }
        if (a.cityIndex !== b.cityIndex) return a.cityIndex - b.cityIndex;
        return a.layerIndex - b.layerIndex;
      }
      // "oldest": ageDays descending (unknown placed at bottom)
      if (aHasAge && !bHasAge) return -1;
      if (!aHasAge && bHasAge) return 1;
      if (aHasAge && bHasAge && a.ageDays !== b.ageDays) {
        return b.ageDays - a.ageDays;
      }
      if (aRank !== bRank) return aRank - bRank;
      if (a.cityIndex !== b.cityIndex) return a.cityIndex - b.cityIndex;
      return a.layerIndex - b.layerIndex;
    });
  }

  function summarizeActivityRows(rows) {
    let overdueCount = 0;
    let approachingCount = 0;
    let okCount = 0;
    let unknownCount = 0;

    rows.forEach(function (r) {
      if (r.alert === "overdue") overdueCount += 1;
      else if (r.alert === "approaching") approachingCount += 1;
      else if (r.alert === "ok") okCount += 1;
      else unknownCount += 1;
    });

    const focusScope = overdueCount > 0
      ? "overdue"
      : (approachingCount > 0 ? "approaching" : "all");
    const focusLabel = focusScope === "overdue"
      ? "最も古い超過項目"
      : (focusScope === "approaching" ? "最も古い接近項目" : "最も古い項目");

    const focusRows = focusScope === "all"
      ? rows
      : rows.filter(function (r) { return r.alert === focusScope; });

    let oldest = null;
    let oldestTieCount = 0;
    focusRows.forEach(function (r) {
      if (typeof r.ageDays === "number" && Number.isFinite(r.ageDays)) {
        if (!oldest || r.ageDays > oldest.ageDays) {
          oldest = r;
          oldestTieCount = 1;
        } else if (r.ageDays === oldest.ageDays) {
          oldestTieCount += 1;
        }
      }
    });
    if (!oldest && focusRows.length > 0) {
      oldest = focusRows[0];
      oldestTieCount = focusRows.length;
    }

    return {
      total: rows.length,
      overdueCount: overdueCount,
      approachingCount: approachingCount,
      okCount: okCount,
      unknownCount: unknownCount,
      focusScope: focusScope,
      focusLabel: focusLabel,
      oldest: oldest,
      oldestTieCount: oldestTieCount
    };
  }

  function applyActivityParamsToControls(params) {
    const p = params || {};
    const cityVal = p.city && CITY_ID_SET.has(p.city) ? p.city : "";
    const sortVal = normalizeActivitySortMode(p.sort);
    state.activityFilter = { city: cityVal, sort: sortVal };
    const citySel = document.getElementById("activity-city");
    if (citySel) citySel.value = cityVal;
    syncActivitySortButtons();
  }

  function syncActivitySortButtons() {
    const mode = normalizeActivitySortMode(state.activityFilter.sort);
    document.querySelectorAll("[data-activity-sort]").forEach(function (btn) {
      const isAct = btn.getAttribute("data-activity-sort") === mode;
      btn.setAttribute("aria-pressed", isAct ? "true" : "false");
    });
  }

  function readActivityControlsAndSyncUrl() {
    const citySel = document.getElementById("activity-city");
    state.activityFilter.city = citySel ? citySel.value : "";
    syncActivitySortButtons();
    const targetHash = buildHash("activity", state.activityFilter);
    replaceCurrentHashState(targetHash);
    renderActivity();
  }

  function formatActivityAgeText(ageDays) {
    if (typeof ageDays !== "number" || !Number.isFinite(ageDays)) return "未確認";
    if (ageDays < 0) return "未来日 (" + Math.abs(ageDays) + "日後)";
    return ageDays + "日経過";
  }

  function formatActivityDueText(row) {
    if (!row.effectiveDueDate) {
      return row.dueNoneLabel || "未確認";
    }
    if (typeof row.daysRemaining !== "number" || !Number.isFinite(row.daysRemaining)) {
      return row.effectiveDueDate;
    }
    if (row.daysRemaining < 0) {
      return row.effectiveDueDate + "（" + Math.abs(row.daysRemaining) + "日超過）";
    }
    if (row.daysRemaining === 0) {
      return row.effectiveDueDate + "（本日期限）";
    }
    return row.effectiveDueDate + "（残" + row.daysRemaining + "日）";
  }

  function renderActivityLedgerStatus() {
    const statusEl = document.getElementById("activity-ledger-status");
    if (!statusEl) return;
    const ld = state.ledgerLoad;
    if (ld.status === "loading") {
      statusEl.className = "notice-card activity-ledger-notice";
      statusEl.innerHTML = '<p class="notice-note">収集台帳（<code>state/collection-ledger.json</code>）を読み込んでいます...</p>';
      return;
    }
    if (ld.status === "error" && !state.data.ledger) {
      statusEl.className = "alert-box alert-warn activity-ledger-notice";
      statusEl.innerHTML =
        '<p class="alert-title">収集台帳（state/collection-ledger.json）を取得できませんでした</p>' +
        '<p class="notice-note mb-8">議会レイヤーの確認日・次回確認期限など収集台帳に依存する項目は「未確認」と表示しています（推測で日付を補完していません）。</p>' +
        '<button type="button" class="btn btn-secondary" id="btn-activity-ledger-retry">収集台帳を再取得</button>';
      const retryBtn = document.getElementById("btn-activity-ledger-retry");
      if (retryBtn) {
        retryBtn.addEventListener("click", function () {
          loadCollectionLedger(true);
          renderActivity();
        });
      }
      return;
    }
    statusEl.className = "hidden";
    statusEl.innerHTML = "";
  }

  function renderActivity() {
    if (!state.data.ledger && state.ledgerLoad.status === "idle") {
      loadCollectionLedger(false);
    }

    renderActivityLedgerStatus();
    syncActivitySortButtons();

    const built = buildActivityRows();
    const filterCity = state.activityFilter.city;
    const filtered = filterCity
      ? built.rows.filter(function (r) { return r.cityId === filterCity; })
      : built.rows;
    const sorted = sortActivityRows(filtered, state.activityFilter.sort);
    const summary = summarizeActivityRows(sorted);

    const summaryEl = document.getElementById("activity-summary");
    if (summaryEl) {
      const oldestHtml = summary.oldest
        ? '<p class="activity-summary-oldest-main">' +
            escapeHtml(summary.oldest.cityName + "・" + summary.oldest.layerLabel) +
          '</p>' +
          '<p class="activity-summary-sub">' +
            escapeHtml((summary.oldest.lastCheckedAt || "未確認") + "（" + formatActivityAgeText(summary.oldest.ageDays) + "）" +
              (summary.oldestTieCount > 1 ? " ほか" + (summary.oldestTieCount - 1) + "件同日" : "")) +
          '</p>'
        : '<p class="activity-summary-oldest-main">未確認</p>' +
          '<p class="activity-summary-sub">確認日が取得できた項目がありません</p>';

      summaryEl.innerHTML =
        '<div class="activity-summary-card activity-summary-card-overdue" data-activity-summary="overdue">' +
          '<span class="activity-summary-label">期限超過（赤）</span>' +
          '<span class="activity-summary-value' + (summary.overdueCount > 0 ? " has-alert" : "") + '">' +
            escapeHtml(String(summary.overdueCount)) + '件' +
          '</span>' +
        '</div>' +
        '<div class="activity-summary-card activity-summary-card-approaching" data-activity-summary="approaching">' +
          '<span class="activity-summary-label">期限接近（黄）</span>' +
          '<span class="activity-summary-value' + (summary.approachingCount > 0 ? " has-alert" : "") + '">' +
            escapeHtml(String(summary.approachingCount)) + '件' +
          '</span>' +
        '</div>' +
        '<div class="activity-summary-card activity-summary-card-oldest" data-activity-summary="oldest">' +
          '<span class="activity-summary-label">' + escapeHtml(summary.focusLabel) + '</span>' +
          oldestHtml +
        '</div>';
    }

    const metaEl = document.getElementById("activity-result-meta");
    if (metaEl) {
      const scopeLabel = filterCity ? getCityName(filterCity) : "全" + CITY_ORDER.length + "自治体";
      const sortMode = normalizeActivitySortMode(state.activityFilter.sort);
      const sortLabel = sortMode === "city"
        ? "自治体順"
        : (sortMode === "oldest" ? "古い順（経過日数降順）" : "要対応順（超過→接近→未確認→正常）");
      const unkPart = summary.unknownCount > 0 ? "／未確認 " + summary.unknownCount + "件" : "";
      metaEl.textContent = scopeLabel + "：" + sorted.length + "項目（基準日 " + built.todayIso + "・" + sortLabel + unkPart + "）";
    }

    const listEl = document.getElementById("activity-list");
    if (!listEl) return;

    if (sorted.length === 0) {
      listEl.innerHTML = '<div class="empty-state"><p>表示対象の項目がありません。</p></div>';
      return;
    }

    listEl.innerHTML = sorted.map(function (row) {
      const aMeta = ACTIVITY_ALERT_META[row.alert] || ACTIVITY_ALERT_META.unknown;
      const checkedText = row.lastCheckedAt || "未確認";
      const ageText = formatActivityAgeText(row.ageDays);
      const dueText = formatActivityDueText(row);
      return '<article class="activity-row ' + escapeHtml(aMeta.rowCls) + '" role="listitem"' +
        ' data-activity-row="1"' +
        ' data-city-id="' + escapeHtml(row.cityId) + '"' +
        ' data-layer="' + escapeHtml(row.layerKey) + '"' +
        ' data-alert="' + escapeHtml(row.alert) + '"' +
        ' data-age-days="' + escapeHtml(row.ageDays !== null ? String(row.ageDays) : "") + '">' +
        '<div class="activity-row-head">' +
          '<div class="activity-row-id">' +
            '<span class="activity-city-name">' + escapeHtml(row.cityName) + '</span>' +
            '<span class="activity-layer-tag">' + escapeHtml(row.layerLabel) + '</span>' +
          '</div>' +
          '<span class="badge ' + escapeHtml(aMeta.cls) + '" data-activity-status-badge="' + escapeHtml(row.alert) + '">' +
            escapeHtml(aMeta.label) +
          '</span>' +
        '</div>' +
        '<div class="activity-row-metrics">' +
          '<div class="activity-metric">' +
            '<span class="activity-metric-label">最新確認日</span>' +
            '<span class="activity-metric-val">' + escapeHtml(checkedText) + '</span>' +
          '</div>' +
          '<div class="activity-metric">' +
            '<span class="activity-metric-label">経過日数</span>' +
            '<span class="activity-metric-val">' + escapeHtml(ageText) + '</span>' +
          '</div>' +
          '<div class="activity-metric activity-metric-due">' +
            '<span class="activity-metric-label">次回確認期限</span>' +
            '<span class="activity-metric-val">' + escapeHtml(dueText) + '</span>' +
          '</div>' +
        '</div>' +
        (row.note ? '<p class="activity-row-note">' + escapeHtml(row.note) + '</p>' : "") +
      '</article>';
    }).join("");
  }

  function renderMaintenancePatrolSummary() {
    const patrolSummary = document.getElementById("maint-patrol-summary");
    if (!patrolSummary) return;
    const ledger = state.data.ledger;
    const rq = state.data.reviewQueue;
    const parts = [];
    if (ledger && ledger.layers && typeof ledger.layers === "object") {
      const lLabels = [
        ["council", "議会"],
        ["bids", "入札"],
        ["budgets", "予算"],
        ["plans", "計画"],
        ["proposals", "営業仮説"]
      ];
      const lBadges = lLabels.map(function (pair) {
        const obj = ledger.layers[pair[0]];
        if (!obj) return "";
        const nextTxt = obj.nextCheckAt || obj.nextCheckEarliest || "-";
        let cls = "badge-ok";
        let extra = "";
        if (pair[0] === "council" && obj.fetchErrorCount > 0) {
          cls = "badge-fail";
          extra = " (エラー" + obj.fetchErrorCount + ")";
        } else if (pair[0] === "proposals" && obj.staleCount > 0) {
          cls = "badge-warn";
          extra = " (要再確認" + obj.staleCount + ")";
        }
        return '<span class="badge ' + cls + '">' + escapeHtml(pair[1] + ": 次回 " + nextTxt + extra) + '</span>';
      }).join("");
      parts.push(
        '<div class="badge-row">' +
          '<span class="badge badge-info">収集台帳 (v' + escapeHtml(String(ledger.schemaVersion || "-")) + ')</span>' +
          lBadges +
        '</div>'
      );
    }
    if (rq && rq.summary && typeof rq.summary === "object") {
      const s = rq.summary;
      const openCnt = Number(s.open || 0);
      const revCnt = Number(s.in_review || 0);
      const riskCnt = Number(s.orderedRiskOpen || 0);
      parts.push(
        '<div class="badge-row mt-8">' +
          '<span class="badge badge-info">仮説見直しキュー</span>' +
          '<span class="badge ' + (openCnt > 0 ? "badge-warn" : "badge-ok") + '">未処理(open): ' + escapeHtml(String(openCnt)) + '件</span>' +
          '<span class="badge ' + (revCnt > 0 ? "badge-warn" : "badge-neutral") + '">確認中(in_review): ' + escapeHtml(String(revCnt)) + '件</span>' +
          '<span class="badge ' + (riskCnt > 0 ? "badge-urgent" : "badge-confirmed") + '">既発注化要注意: ' + escapeHtml(String(riskCnt)) + '件</span>' +
        '</div>'
      );
    }
    patrolSummary.innerHTML = parts.length
      ? parts.join("")
      : '<p class="muted-text">収集台帳・見直しキュー情報は未読込です。</p>';
  }

  function tallySpecificity(items, urlGetter, layer) {
    const out = { total: items.length, direct: 0, list: 0, portal: 0, none: 0 };
    items.forEach(function (it) {
      const code = urlGetter(it);
      if (Object.prototype.hasOwnProperty.call(out, code)) {
        out[code] += 1;
      } else {
        out.none += 1;
      }
    });
    return out;
  }

  function renderMaintenanceSpecificity() {
    const specTable = document.getElementById("maint-specificity-table");
    const evSummary = document.getElementById("maint-evidence-summary");
    const plans = (state.data.plans && state.data.plans.items) || [];
    const budgets = (state.data.budgets && state.data.budgets.items) || [];
    const bids = (state.data.bids && state.data.bids.items) || [];
    const proposals = (state.data.proposals && state.data.proposals.items) || [];

    if (evSummary) {
      let sumPlans = 0;
      let sumBudgets = 0;
      let sumBids = 0;
      let sumCouncils = 0;
      let staleCount = 0;
      let orderedRiskCount = 0;
      proposals.forEach(function (p) {
        const c = getProposalEvidenceCounts(p);
        sumPlans += c.plans;
        sumBudgets += c.budgets;
        sumBids += c.bids;
        sumCouncils += c.councils;
        const f = getProposalFreshness(p);
        if (f.isStale) staleCount += 1;
        if (f.hasOrderedRisk) orderedRiskCount += 1;
      });
      const rqSummary = (state.data.reviewQueue && state.data.reviewQueue.summary) || {};
      const rqOpenTotal = Number(rqSummary.open || 0) + Number(rqSummary.in_review || 0);
      evSummary.innerHTML =
        '<div class="badge-row">' +
          '<span class="badge badge-info">営業仮説: ' + escapeHtml(String(proposals.length)) + '件</span>' +
          '<span class="badge badge-ok">紐付け済 計画: ' + escapeHtml(String(sumPlans)) + '</span>' +
          '<span class="badge badge-ok">予算: ' + escapeHtml(String(sumBudgets)) + '</span>' +
          '<span class="badge badge-ok">入札: ' + escapeHtml(String(sumBids)) + '</span>' +
          '<span class="badge badge-ok">議会: ' + escapeHtml(String(sumCouncils)) + '</span>' +
          (orderedRiskCount > 0
            ? '<span class="badge badge-urgent">既発注化要注意: ' + escapeHtml(String(orderedRiskCount)) + '件</span>'
            : "") +
          (staleCount > 0
            ? '<span class="badge badge-warn">原典鮮度 要再確認: ' + escapeHtml(String(staleCount)) + '件</span>'
            : '<span class="badge badge-confirmed">仮説鮮度: 最新（要再確認 0件 / キュー未処理 ' + escapeHtml(String(rqOpenTotal)) + '件）</span>') +
        '</div>';
    }

    if (!specTable) return;

    const loadedCities = CITY_ORDER.filter(function (c) {
      return state.councilDetails[c.cityId] && state.councilDetails[c.cityId].status === "loaded";
    });
    const loadedCouncilItems = [];
    loadedCities.forEach(function (c) {
      const items = (state.councilDetails[c.cityId].data && state.councilDetails[c.cityId].data.items) || [];
      items.forEach(function (it) { loadedCouncilItems.push(it); });
    });

      let totalPlanSources = 0;
      let pinnedPlanSources = 0;
      let mayorPolicyLinkOnlyCount = 0;
      proposals.forEach(function (p) {
        const list = Array.isArray(p && p.planSources) ? p.planSources : [];
        list.forEach(function (s) {
          if (s && typeof s.ref === "string" && s.ref.endsWith(":mayorPolicy")) {
            mayorPolicyLinkOnlyCount += 1;
            return;
          }
          totalPlanSources += 1;
          if (s && typeof s.pdfPage === "number" && Number.isInteger(s.pdfPage) && s.pdfPage >= 1) {
            pinnedPlanSources += 1;
          }
        });
      });

      const cpPdfCount = plans.filter(function (x) { return Boolean(safeHttpUrl(x.comprehensivePlan && x.comprehensivePlan.pdfUrl)); }).length;
      const dxPdfCount = plans.filter(function (x) { return Boolean(safeHttpUrl(x.dxPlan && x.dxPlan.pdfUrl)); }).length;
      const mpPdfCount = plans.filter(function (x) { return Boolean(safeHttpUrl(x.mayorPolicy && x.mayorPolicy.pdfUrl)); }).length;
      const budgetUrlCount = budgets.filter(function (x) { return Boolean(safeHttpUrl(x && x.officialUrl)); }).length;
      let budgetDirectPdfCount = 0;
      let budgetItemsCount = 0;
      budgets.forEach(function (b) {
        const srcs = Array.isArray(b && b.sources) ? b.sources : [];
        srcs.forEach(function (s) {
          if (s && s.specificity === "direct" && safeHttpUrl(s.url)) budgetDirectPdfCount += 1;
        });
        if (Array.isArray(b && b.items)) budgetItemsCount += b.items.length;
      });
      const classifyBudgetSpecificity = function (x) {
        const url = x && x.officialUrl;
        if (Array.isArray(x && x.sources) && url) {
          const matched = x.sources.find(function (s) {
            return s && s.url === url && (s.specificity === "direct" || s.specificity === "list" || s.specificity === "portal");
          });
          if (matched) return matched.specificity;
        }
        return classifyUrlSpecificity(url, "budgets");
      };

      const rows = [
      {
        label: "計画：自治体公式",
        stat: tallySpecificity(plans, function (x) { return classifyUrlSpecificity(x.officialUrl, "plans"); }, "plans"),
        note: ""
      },
      {
        label: "計画：総合計画",
        stat: tallySpecificity(plans, function (x) { return classifyUrlSpecificity((x.comprehensivePlan && (x.comprehensivePlan.url || x.comprehensivePlan.pdfUrl)), "plans"); }, "plans"),
        note: "PDF登録 " + cpPdfCount + "/" + plans.length + "自治体"
      },
      {
        label: "計画：DX推進計画",
        stat: tallySpecificity(plans, function (x) { return classifyUrlSpecificity((x.dxPlan && (x.dxPlan.url || x.dxPlan.pdfUrl)), "plans"); }, "plans"),
        note: "PDF登録 " + dxPdfCount + "/" + plans.length + "自治体"
      },
      {
        label: "計画：施政方針",
        stat: tallySpecificity(plans, function (x) {
          const mp = x.mayorPolicy || {};
          if (mp.status === "UNACQUIRED") return "none";
          return classifyUrlSpecificity(mp.url || mp.pdfUrl, "plans");
        }, "plans"),
        note: "PDF登録 " + mpPdfCount + "/" + plans.length + "自治体（UNACQUIREDはURLなし計上）"
      },
      {
        label: "予算",
        stat: tallySpecificity(budgets, classifyBudgetSpecificity, "budgets"),
        note: budgetUrlCount > 0
          ? ("公式URL登録 " + budgetUrlCount + "/" + budgets.length + "自治体（直リンクPDF " + budgetDirectPdfCount + "件・事業明細 " + budgetItemsCount + "件）")
          : "予算原典URL未整備"
      },
      {
        label: "入札",
        stat: tallySpecificity(bids, function (x) { return classifyUrlSpecificity(x.officialUrl, "bids", x); }, "bids"),
        note: "ポータルトップは管理番号コピー起動対応"
      },
      {
        label: "営業仮説（代表URL）",
        stat: tallySpecificity(proposals, function (x) { return classifyUrlSpecificity(x.officialUrl, "proposals", x); }, "proposals"),
        note: "計画PDF頁特定 " + pinnedPlanSources + "/" + totalPlanSources + "件（施政方針" + mayorPolicyLinkOnlyCount + "件はリンクのみ）"
      },
      {
        label: "議会詳細（取得済 " + loadedCities.length + "/" + CITY_ORDER.length + "自治体）",
        stat: tallySpecificity(loadedCouncilItems, function (x) { return classifyUrlSpecificity(x.officialUrl, "council", x); }, "council"),
        note: loadedCities.length < CITY_ORDER.length ? "未取得自治体は上のボタンで取得可" : "全自治体集計済"
      }
    ];

    specTable.innerHTML =
      '<table class="data-table">' +
        '<thead><tr>' +
          '<th>レイヤー</th><th class="num">総数</th><th class="num">直リンク</th><th class="num">一覧</th><th class="num">ポータル</th><th class="num">URLなし</th><th class="num">直リンク率</th><th>備考</th>' +
        '</tr></thead>' +
        '<tbody>' +
        rows.map(function (r) {
          const st = r.stat;
          return '<tr>' +
            '<td><strong>' + escapeHtml(r.label) + '</strong></td>' +
            '<td class="num">' + escapeHtml(String(st.total)) + '</td>' +
            '<td class="num">' + escapeHtml(String(st.direct)) + '</td>' +
            '<td class="num">' + escapeHtml(String(st.list)) + '</td>' +
            '<td class="num">' + escapeHtml(String(st.portal)) + '</td>' +
            '<td class="num">' + escapeHtml(String(st.none)) + '</td>' +
            '<td class="num">' + escapeHtml(st.total > 0 ? formatPercent(st.direct, st.total) : "-") + '</td>' +
            '<td><span class="muted-text">' + escapeHtml(r.note) + '</span></td>' +
          '</tr>';
        }).join("") +
        '</tbody>' +
      '</table>';
  }

  function runSelfDiagnostics() {
    const outEl = document.getElementById("maint-diag-results");
    if (!outEl) return;

    const checks = [];
    const addCheck = function (name, status, detail, warnLabel) {
      checks.push({ name: name, status: status, detail: detail, warnLabel: warnLabel || "" });
    };

    // 1. Manifest vs actual counts
    const manifest = state.data.manifest;
    if (!manifest || !manifest.layers) {
      addCheck("1. 件数照合（manifest vs 実データ）", "fail", "manifest.json が読み込まれていません。");
    } else {
      const mismatches = [];
      const pairs = [
        ["plans", "plans"],
        ["budgets", "budgets"],
        ["bids", "bids"],
        ["proposals", "proposals"],
        ["council", "councilIndex"]
      ];
      const summaryParts = [];
      pairs.forEach(function (pair) {
        const mKey = pair[0];
        const dKey = pair[1];
        const declared = manifest.layers[mKey] && manifest.layers[mKey].count;
        const actual = state.data[dKey] && Array.isArray(state.data[dKey].items) ? state.data[dKey].items.length : null;
        summaryParts.push(mKey + "=" + actual + "/" + declared);
        if (actual !== declared) {
          mismatches.push(mKey + " (manifest=" + declared + ", actual=" + actual + ")");
        }
      });

      // Also check council index internal counts (raw status matches manifest; withdrawn separated in UI)
      const ci = state.data.councilIndex;
      let withdrawnNote = "";
      if (ci && ci.counts && Array.isArray(ci.items)) {
        if (ci.counts.total !== ci.items.length) {
          mismatches.push("council.index counts.total (" + ci.counts.total + " != " + ci.items.length + ")");
        }
        const stat = countCouncilStatuses(ci.items);
        const rawMap = {
          confirmed: stat.rawConfirmed,
          provisional: stat.rawProvisional,
          unknown: stat.rawUnknown
        };
        COUNCIL_STATUS_ORDER.forEach(function (st) {
          const mVal = manifest.layers.council && manifest.layers.council.byStatus && manifest.layers.council.byStatus[st];
          if (typeof mVal === "number" && mVal !== rawMap[st]) {
            mismatches.push("council.byStatus." + st + " (" + mVal + " != " + rawMap[st] + ")");
          }
        });
        if (stat.withdrawn > 0) {
          withdrawnNote = "（表示集計では答弁なし・取り下げ等 " + stat.withdrawn + "件を未確認から分離）";
        }
      }

      if (mismatches.length === 0) {
        addCheck("1. 件数照合（manifest vs 実データ）", "pass", "全レイヤー一致: " + summaryParts.join(", ") + withdrawnNote);
      } else {
        addCheck("1. 件数照合（manifest vs 実データ）", "fail", "不一致: " + mismatches.join(" / "));
      }
    }

    // 2. Council status enum & duplicate IDs + proposal ordered separation
    const councilItems = (state.data.councilIndex && state.data.councilIndex.items) || [];
    const badStatus = councilItems.filter(function (it) {
      return COUNCIL_STATUS_ORDER.indexOf(it.status) === -1;
    });
    const idSet = new Set();
    let dupCount = 0;
    councilItems.forEach(function (it) {
      if (idSet.has(it.id)) dupCount += 1;
      idSet.add(it.id);
    });
    const proposalItems = (state.data.proposals && state.data.proposals.items) || [];
    const orderedMismatch = proposalItems.filter(function (p) {
      return Boolean(p.isAlreadyOrdered) !== (p.aiState === "ordered_follow");
    });

    if (councilItems.length === 0) {
      addCheck("2. status値・既発注整合性", "fail", "議会データが0件または未読込です。");
    } else if (badStatus.length === 0 && dupCount === 0 && orderedMismatch.length === 0) {
      addCheck(
        "2. status値・既発注整合性",
        "pass",
        "議会" + councilItems.length + "件すべて有効status・ID重複0件 / 営業仮説" + proposalItems.length + "件の既発注フラグ整合OK"
      );
    } else {
      addCheck(
        "2. status値・既発注整合性",
        "fail",
        "不正status=" + badStatus.length + "件 / ID重複=" + dupCount + "件 / 既発注フラグ不整合=" + orderedMismatch.length + "件"
      );
    }

    // 3. Official URLs (loaded layers + lazy-loaded council details)
    const missingUrls = [];
    const checkUrlList = function (label, items, getter) {
      items.forEach(function (it, idx) {
        const u = getter(it);
        if (!safeHttpUrl(u)) {
          missingUrls.push(label + "#" + (it.id || it.cityId || it.controlNo || idx));
        }
      });
    };
    checkUrlList("plans", (state.data.plans && state.data.plans.items) || [], function (x) { return x.officialUrl; });
    ((state.data.plans && state.data.plans.items) || []).forEach(function (pl) {
      (APP_META.planKeys || []).forEach(function (k) {
        const sub = pl && pl[k];
        if (!sub || typeof sub !== "object") return;
        ["url", "pdfUrl", "refCandidateUrl", "electionRefUrl"].forEach(function (f) {
          if (sub[f] !== null && sub[f] !== undefined && sub[f] !== "" && !safeHttpUrl(sub[f])) {
            missingUrls.push("plans/" + pl.cityId + "." + k + "." + f);
          }
        });
      });
    });
    checkUrlList("bids", (state.data.bids && state.data.bids.items) || [], function (x) { return x.officialUrl; });
    checkUrlList("proposals", proposalItems, function (x) { return x.officialUrl; });

    const loadedCities = CITY_ORDER.filter(function (c) {
      return state.councilDetails[c.cityId] && state.councilDetails[c.cityId].status === "loaded";
    });
    let checkedCouncilDetailItems = 0;
    loadedCities.forEach(function (c) {
      const items = (state.councilDetails[c.cityId].data && state.councilDetails[c.cityId].data.items) || [];
      checkedCouncilDetailItems += items.length;
      checkUrlList("council/" + c.cityId, items, function (x) { return x.officialUrl; });
    });

    if (missingUrls.length > 0) {
      addCheck(
        "3. 出典URL有無（詳細取得済み範囲）",
        "fail",
        "無効または欠落URL " + missingUrls.length + "件: " + missingUrls.slice(0, 5).join(", ")
      );
    } else if (loadedCities.length === 0) {
      addCheck(
        "3. 出典URL有無（詳細取得済み範囲）",
        "warn",
        "plans/bids/proposals の出典URLは全件有効。議会詳細は未取得（0/" + CITY_ORDER.length + "自治体）のため未検証。上の「全自治体の議会詳細を取得して診断」で全件検証できます。",
        "一部未取得"
      );
    } else {
      addCheck(
        "3. 出典URL有無（詳細取得済み範囲）",
        loadedCities.length === CITY_ORDER.length ? "pass" : "warn",
        "plans/bids/proposals＋議会詳細 " + loadedCities.length + "/" + CITY_ORDER.length + "自治体（" + checkedCouncilDetailItems + "件）の出典URLすべて http/https 有効。",
        "一部未取得"
      );
    }

    // 4. Storage key read/write round-trip (non-destructive)
    try {
      const testPropId = "__diag_roundtrip_v3__";
      const prevNotesRaw = SafeStorage.getItem(STORAGE_KEYS.notes);
      const prevReportsRaw = SafeStorage.getItem(STORAGE_KEYS.reports);
      const prevSettingsRaw = SafeStorage.getItem(STORAGE_KEYS.settings);

      const tempNotes = loadJsonStorage(STORAGE_KEYS.notes, {});
      tempNotes[testPropId] = { decision: "watch", memo: "diag-ok", nextDate: "2026-12-31", checked: ["__diag_q01"] };
      saveJsonStorage(STORAGE_KEYS.notes, tempNotes);
      const readBackNotes = loadJsonStorage(STORAGE_KEYS.notes, {});
      const notesOk = Boolean(readBackNotes[testPropId] && readBackNotes[testPropId].memo === "diag-ok");

      // Restore exact previous notes
      if (prevNotesRaw === null) {
        SafeStorage.removeItem(STORAGE_KEYS.notes);
      } else {
        SafeStorage.setItem(STORAGE_KEYS.notes, prevNotesRaw);
      }

      // Verify reports & settings keys round-trip cleanly without clobbering
      const testReports = loadJsonStorage(STORAGE_KEYS.reports, []);
      saveJsonStorage(STORAGE_KEYS.reports, testReports);
      const reportsOk = Array.isArray(loadJsonStorage(STORAGE_KEYS.reports, null));
      if (prevReportsRaw === null) SafeStorage.removeItem(STORAGE_KEYS.reports);
      else SafeStorage.setItem(STORAGE_KEYS.reports, prevReportsRaw);

      const testSettings = loadJsonStorage(STORAGE_KEYS.settings, {});
      saveJsonStorage(STORAGE_KEYS.settings, testSettings);
      const settingsOk = typeof loadJsonStorage(STORAGE_KEYS.settings, null) === "object";
      if (prevSettingsRaw === null) SafeStorage.removeItem(STORAGE_KEYS.settings);
      else SafeStorage.setItem(STORAGE_KEYS.settings, prevSettingsRaw);

      if (notesOk && reportsOk && settingsOk) {
        addCheck(
          "4. 保存キー読み書き (msl_v254_*)",
          "pass",
          "notes/reports/settings 読み書き正常（localStorage利用可=" + SafeStorage.isAvailable() + "、既存メモ件数=" + countSavedNotes() + "件）"
        );
      } else {
        addCheck("4. 保存キー読み書き (msl_v254_*)", "fail", "読み書き検証に失敗しました。");
      }
    } catch (e) {
      addCheck("4. 保存キー読み書き (msl_v254_*)", "fail", "例外発生: " + (e && e.message ? e.message : String(e)));
    }

    // 5. Proposal evidenceRefs integrity & bid date skew
    const missingEvidence = [];
    const flaggedEvidence = [];
    let skewWarnings = 0;
    const councilIdSet = new Set(councilItems.map(function (c) { return c.id; }));
    const planMap = new Map(((state.data.plans && state.data.plans.items) || []).map(function (p) { return [p.cityId, p]; }));
    const budgetIdSet = new Set(((state.data.budgets && state.data.budgets.items) || []).map(function (b) { return b.cityId; }));
    const budgetItemIdSet = new Set();
    ((state.data.budgets && state.data.budgets.items) || []).forEach(function (b) {
      (Array.isArray(b && b.items) ? b.items : []).forEach(function (it) {
        if (it && it.id) budgetItemIdSet.add(it.id);
      });
      (Array.isArray(b && b.archives) ? b.archives : []).forEach(function (arch) {
        (Array.isArray(arch && arch.items) ? arch.items : []).forEach(function (it) {
          if (it && it.id) budgetItemIdSet.add(it.id);
        });
      });
    });

    proposalItems.forEach(function (p) {
      const refs = p && p.evidenceRefs;
      if (!refs || typeof refs !== "object") {
        missingEvidence.push(p.id + ":evidenceRefs欠落");
        return;
      }
      (refs.bids || []).forEach(function (bref) {
        const b = findBidByRef(bref, p.cityId);
        if (!b) missingEvidence.push(p.id + ":bid=" + bref);
        else if (b.deletionRecommended || b.dataQualityFlag || BLOCKED_BID_STATUS_SET.has(b.verificationStatus)) {
          flaggedEvidence.push(p.id + ":bid=" + bref);
        }
      });
      (refs.councils || []).forEach(function (cid) {
        if (!councilIdSet.has(cid)) missingEvidence.push(p.id + ":council=" + cid);
      });
      (refs.plans || []).forEach(function (pref) {
        const parts = String(pref).split(":");
        const po = planMap.get(parts[0]);
        if (!po || !parts[1] || !po[parts[1]]) missingEvidence.push(p.id + ":plan=" + pref);
      });
      if (!Array.isArray(p.planSources)) {
        missingEvidence.push(p.id + ":planSources欠落");
      } else {
        const refSet = new Set(refs.plans || []);
        const srcRefSet = new Set();
        p.planSources.forEach(function (ps) {
          if (!ps || !ps.ref || !refSet.has(ps.ref)) {
            missingEvidence.push(p.id + ":planSource=" + (ps && ps.ref));
          } else {
            srcRefSet.add(ps.ref);
          }
        });
        refSet.forEach(function (r) {
          if (!srcRefSet.has(r)) missingEvidence.push(p.id + ":planSource未登録=" + r);
        });
      }
      (refs.budgets || []).forEach(function (bref) {
        if (!budgetIdSet.has(bref) && !budgetItemIdSet.has(bref)) missingEvidence.push(p.id + ":budget=" + bref);
      });
      const f = getProposalFreshness(p);
      if (f.isStale || (!f.lastVerified && f.layerBidLag)) skewWarnings += 1;
    });

    const rqDiagSummary = (state.data.reviewQueue && state.data.reviewQueue.summary) || {};
    const rqDiagOpen = Number(rqDiagSummary.open || 0) + Number(rqDiagSummary.in_review || 0);
    const propLayerLag = Boolean(
      state.data.proposals && state.data.bids &&
      state.data.proposals.updatedAt && state.data.bids.updatedAt &&
      state.data.proposals.updatedAt < state.data.bids.updatedAt
    );

    if (missingEvidence.length > 0 || flaggedEvidence.length > 0) {
      addCheck(
        "5. 営業仮説 evidenceRefs 整合性",
        "fail",
        "参照先欠落=" + missingEvidence.length + "件 / 未確認フラグ入札紐付け=" + flaggedEvidence.length + "件 (" + missingEvidence.concat(flaggedEvidence).slice(0, 5).join(", ") + ")"
      );
    } else if (skewWarnings > 0 || rqDiagOpen > 0 || propLayerLag) {
      const warnParts = [];
      if (skewWarnings > 0) warnParts.push("個別原典の鮮度ズレ=" + skewWarnings + "件");
      if (rqDiagOpen > 0) warnParts.push("見直しキュー未処理=" + rqDiagOpen + "件");
      if (propLayerLag && skewWarnings === 0) warnParts.push("proposals.updatedAt < bids.updatedAt");
      addCheck(
        "5. 営業仮説 evidenceRefs 整合性",
        "warn",
        "全" + proposalItems.length + "件の参照先は実在・検証済。ただし再確認対象があります（" + warnParts.join(" / ") + "）。",
        "要確認 (WARN)"
      );
    } else {
      addCheck(
        "5. 営業仮説 evidenceRefs 整合性",
        "pass",
        "全" + proposalItems.length + "件の evidenceRefs 参照先実在・未確認フラグ除外・4原典鮮度整合OK"
      );
    }

    const passCount = checks.filter(function (c) { return c.status === "pass"; }).length;
    const failCount = checks.filter(function (c) { return c.status === "fail"; }).length;

    outEl.innerHTML =
      '<div class="badge-row mt-8">' +
        '<span class="badge ' + (failCount > 0 ? "badge-fail" : "badge-ok") + '">結果: PASS ' + passCount + ' / 全' + checks.length + '項目' + (failCount > 0 ? ' (FAIL ' + failCount + ')' : '') + '</span>' +
      '</div>' +
      '<div class="diag-list">' +
      checks.map(function (c) {
        const bCls = c.status === "pass" ? "badge-ok" : (c.status === "fail" ? "badge-fail" : "badge-warn");
        const bTxt = c.status === "pass" ? "PASS" : (c.status === "fail" ? "FAIL" : (c.warnLabel || "要確認 (WARN)"));
        return '<div class="diag-item">' +
          '<div class="diag-item-head">' +
            '<span class="diag-item-name">' + escapeHtml(c.name) + '</span>' +
            '<span class="badge ' + bCls + '">' + bTxt + '</span>' +
          '</div>' +
          '<p class="diag-item-detail">' + escapeHtml(c.detail) + '</p>' +
        '</div>';
      }).join("") +
      '</div>';
  }

  async function loadAllCouncilDetailsAndDiagnose() {
    const btn = document.getElementById("btn-diag-load-all");
    const specBtn = document.getElementById("btn-spec-load-all");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "全自治体の議会詳細を取得中...";
    }
    if (specBtn) {
      specBtn.disabled = true;
      specBtn.textContent = "議会詳細を取得中...";
    }
    try {
      await Promise.all(
        CITY_ORDER.map(function (c) {
          return loadCityCouncilDetail(c.cityId, false);
        })
      );
      renderMaintenance();
      runSelfDiagnostics();
      showToast("全自治体の議会詳細を取得して診断・集計しました");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "全自治体の議会詳細を取得して診断";
      }
      if (specBtn) {
        specBtn.disabled = false;
        specBtn.textContent = "議会詳細を取得して全件集計";
      }
    }
  }

  function exportNotesMarkdown() {
    const proposals = (state.data.proposals && state.data.proposals.items) || [];
    const propMap = new Map(proposals.map(function (p) { return [p.id, p]; }));
    const lines = ["# 自治体営業参謀 v3 訪問メモ", ""];
    let count = 0;

    Object.keys(state.notes).forEach(function (id) {
      const n = state.notes[id];
      if (!n || (!n.decision && !n.memo && !n.nextDate && !(Array.isArray(n.checked) && n.checked.length))) return;
      count += 1;
      const p = propMap.get(id);
      const heading = p ? getCityName(p.cityId) + "｜" + p.title : id;
      lines.push("## " + heading);
      if (n.decision) lines.push("- 判断: " + (getDecisionLabel(n.decision) || n.decision));
      if (n.nextDate) lines.push("- 次回確認日: " + n.nextDate);
      if (Array.isArray(n.checked) && n.checked.length) {
        lines.push("- 確認済み質問: " + n.checked.length + "件");
      }
      if (n.memo) lines.push("- メモ: " + n.memo);
      lines.push("");
    });

    if (count === 0) {
      showToast("保存された訪問メモがありません");
      return;
    }
    copyToClipboard(lines.join("\n"), "訪問メモ（" + count + "件）をMarkdownでコピーしました");
  }

  function downloadNotesJson() {
    const today = new Date().toISOString().slice(0, 10);
    triggerDownload(
      "visit_notes_backup_" + today + ".json",
      JSON.stringify(state.notes, null, 2),
      "application/json;charset=utf-8"
    );
    showToast("訪問メモをJSONバックアップDLしました（公開場所へ上げないでください）");
  }

  /* ==========================================================================
     13b. Copilot Brief Markdown Export (lazy-loads assets/app-export.js)
     ========================================================================== */
  let copilotExportInProgress = false;
  let appExportLoadPromise = null;

  function ensureAppExportLoaded() {
    if (window.PublicEyeExport && typeof window.PublicEyeExport.buildCopilotBriefMarkdown === "function") {
      return Promise.resolve(window.PublicEyeExport);
    }
    if (appExportLoadPromise) {
      return appExportLoadPromise;
    }
    appExportLoadPromise = new Promise(function (resolve, reject) {
      const script = document.createElement("script");
      script.src = APP_EXPORT_SCRIPT_PATH;
      script.async = true;
      script.onload = function () {
        if (window.PublicEyeExport && typeof window.PublicEyeExport.buildCopilotBriefMarkdown === "function") {
          resolve(window.PublicEyeExport);
        } else {
          appExportLoadPromise = null;
          reject(new Error("MD出力モジュールの初期化に失敗しました"));
        }
      };
      script.onerror = function () {
        appExportLoadPromise = null;
        reject(new Error("MD出力モジュール（" + APP_EXPORT_SCRIPT_PATH + "）の読み込みに失敗しました"));
      };
      const parent = document.head || document.body || document.documentElement;
      parent.appendChild(script);
    });
    return appExportLoadPromise;
  }

  function mdFormatLocalTimestamp(dateObj) {
    return window.PublicEyeExport.mdFormatLocalTimestamp(dateObj);
  }

  function mdFormatFileDate(dateObj) {
    return window.PublicEyeExport.mdFormatFileDate(dateObj);
  }

  function getLoadedCouncilDetailById(councilId, cityId) {
    if (cityId && state.councilDetails[cityId] && state.councilDetails[cityId].status === "loaded") {
      return state.councilDetails[cityId].map.get(councilId) || null;
    }
    const keys = Object.keys(state.councilDetails);
    for (let i = 0; i < keys.length; i += 1) {
      const entry = state.councilDetails[keys[i]];
      if (entry && entry.status === "loaded" && entry.map.has(councilId)) {
        return entry.map.get(councilId);
      }
    }
    return null;
  }

  async function ensureCouncilDetailsForExport(targetCityId) {
    const targets = targetCityId && CITY_ID_SET.has(targetCityId)
      ? [targetCityId]
      : CITY_ORDER.map(function (c) { return c.cityId; });
    const missing = targets.filter(function (cid) {
      return !state.councilDetails[cid] || state.councilDetails[cid].status !== "loaded";
    });
    if (missing.length === 0) return { loaded: targets.length, total: targets.length };
    await runWithConcurrency(
      missing.map(function (cid) {
        return function () { return loadCityCouncilDetail(cid, false); };
      }),
      OFFLINE_SAVE_CONCURRENCY
    );
    const loadedCount = targets.filter(function (cid) {
      return state.councilDetails[cid] && state.councilDetails[cid].status === "loaded";
    }).length;
    return { loaded: loadedCount, total: targets.length };
  }

  async function ensureBidDetailsForExport(targetCityId) {
    const targets = targetCityId && CITY_ID_SET.has(targetCityId)
      ? [targetCityId]
      : CITY_ORDER.map(function (c) { return c.cityId; });
    const missing = targets.filter(function (cid) {
      return !state.bidDetails[cid] || state.bidDetails[cid].status !== "loaded";
    });
    if (missing.length === 0) return { loaded: targets.length, total: targets.length };
    await runWithConcurrency(
      missing.map(function (cid) {
        return function () { return loadCityBidDetail(cid, false); };
      }),
      OFFLINE_SAVE_CONCURRENCY
    );
    const loadedCount = targets.filter(function (cid) {
      return state.bidDetails[cid] && state.bidDetails[cid].status === "loaded";
    }).length;
    return { loaded: loadedCount, total: targets.length };
  }

  function buildCopilotBriefMarkdown(targetCityId, generatedAtStr, opts) {
    if (!window.PublicEyeExport || typeof window.PublicEyeExport.buildCopilotBriefMarkdown !== "function") {
      throw new Error("PublicEyeExport is not loaded. Ensure assets/app-export.js loads before assets/app.js.");
    }
    return window.PublicEyeExport.buildCopilotBriefMarkdown(targetCityId, generatedAtStr, {
      meta: APP_META,
      data: state.data,
      cityOrder: CITY_ORDER,
      cityIdSet: CITY_ID_SET,
      getCityName: getCityName,
      safeHttpUrl: safeHttpUrl,
      classifyUrlSpecificity: classifyUrlSpecificity,
      isOrderedProposal: isOrderedProposal,
      getEffectiveCouncilStatus: getEffectiveCouncilStatus,
      getLoadedCouncilDetailById: getLoadedCouncilDetailById,
      getMergedBidRecord: getMergedBidRecord,
      findPlanSourceForRef: findPlanSourceForRef,
      buildPdfPageUrl: buildPdfPageUrl,
      formatPdfPageBadgeText: formatPdfPageBadgeText,
      normalizeCheckQuestions: normalizeCheckQuestions,
      formatBidAmount: formatBidAmount,
      formatAmountBasis: formatAmountBasis,
      formatContractStatus: formatContractStatus,
      formatExceptionStatus: formatExceptionStatus,
      formatProgressDisplay: formatProgressDisplay,
      formatSessionKey: formatSessionKey,
      sortCouncilByDateDesc: sortCouncilByDateDesc,
      sortBidsByOpenDateDesc: sortBidsByOpenDateDesc
    }, opts);
  }

  function setCopilotExportBusy(busy, statusText) {
    copilotExportInProgress = Boolean(busy);
    ["btn-copilot-dl-md", "btn-copilot-copy-md"].forEach(function (id) {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = Boolean(busy);
    });
    const statusEl = document.getElementById("copilot-export-status");
    if (statusEl && statusText !== undefined) {
      statusEl.textContent = statusText;
    }
  }

  async function handleCopilotMdExport(action, targetCityId) {
    if (copilotExportInProgress) return;
    if (!state.data.proposals || !state.data.plans || !state.data.budgets || !state.data.bids || !state.data.councilIndex) {
      showToast("公開データの読み込み完了後に出力してください");
      return;
    }
    const resolvedCity = targetCityId && CITY_ID_SET.has(targetCityId) ? targetCityId : "";
    const scopeLabel = resolvedCity ? getCityName(resolvedCity) : "全自治体";

    setCopilotExportBusy(true, scopeLabel + "のMD出力モジュールと議会詳細原典リンクを取得しています...");
    try {
      await ensureAppExportLoaded();
      const fetchInfo = await ensureCouncilDetailsForExport(resolvedCity);
      await ensureBidDetailsForExport(resolvedCity);
      const now = new Date();
      const md = buildCopilotBriefMarkdown(resolvedCity, mdFormatLocalTimestamp(now));
      const fallbackNote = fetchInfo.loaded < fetchInfo.total
        ? "（議会詳細 " + fetchInfo.loaded + "/" + fetchInfo.total + "自治体のみ取得・未取得分は一覧データで出力）"
        : "";

      if (action === "download") {
        const fname = "copilot_brief_" + (resolvedCity || "all") + "_" + mdFormatFileDate(now) + ".md";
        triggerDownload(fname, md, "text/markdown;charset=utf-8");
        const msg = scopeLabel + "のCopilot用MDをダウンロードしました" + fallbackNote;
        setCopilotExportBusy(false, msg + "（" + fname + "）");
        showToast(msg);
      } else {
        const msg = scopeLabel + "のCopilot用MDをクリップボードへコピーしました" + fallbackNote;
        copyToClipboard(md, msg);
        setCopilotExportBusy(false, msg);
      }
    } catch (e) {
      const errMsg = "Copilot用MDの出力に失敗しました: " + (e && e.message ? e.message : String(e));
      setCopilotExportBusy(false, errMsg);
      showToast("Copilot用MDの出力に失敗しました");
    }
  }

  function parseAndValidateNotesJsonText(rawText) {
    const text = String(rawText || "").trim();
    if (!text) {
      return { ok: false, error: "ファイルが空です。有効なバックアップJSONを選択してください。" };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return { ok: false, error: "JSONの構文が不正です。" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "JSONオブジェクト形式（{ ... }）ではありません。" };
    }
    const keys = Object.keys(parsed);
    if (keys.length === 0) {
      return { ok: false, error: "インポート対象の訪問メモが空（0件）です。" };
    }

    const propListForMigration = (state.data.proposals && Array.isArray(state.data.proposals.items))
      ? state.data.proposals.items
      : [];
    const propMapForMigration = new Map();
    propListForMigration.forEach(function (p) {
      if (p && p.id) propMapForMigration.set(p.id, p);
    });

    const cleaned = {};
    keys.forEach(function (k) {
      const item = parsed[k];
      if (!item || typeof item !== "object" || Array.isArray(item)) return;
      const hasKnownField =
        Object.prototype.hasOwnProperty.call(item, "decision") ||
        Object.prototype.hasOwnProperty.call(item, "memo") ||
        Object.prototype.hasOwnProperty.call(item, "nextDate") ||
        Object.prototype.hasOwnProperty.call(item, "checked");
      if (!hasKnownField) return;

      const migratedChecked = Array.isArray(item.checked)
        ? migrateCheckedArrayForProposal(propMapForMigration.get(k) || null, item.checked).checked
        : [];
      const entry = {
        decision: normalizeDecisionId(item.decision),
        memo: typeof item.memo === "string" ? item.memo : "",
        nextDate: typeof item.nextDate === "string" ? item.nextDate : "",
        checked: migratedChecked,
        updatedAt: typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : new Date().toISOString()
      };
      const isNonEmpty = Boolean(entry.decision || entry.memo.trim() || entry.nextDate || entry.checked.length > 0);
      if (isNonEmpty) {
        cleaned[k] = entry;
      }
    });

    const incomingCount = Object.keys(cleaned).length;
    if (incomingCount === 0) {
      return { ok: false, error: "有効な訪問メモ項目が見つかりません（空データまたは別形式のJSONです）。" };
    }
    return { ok: true, cleaned: cleaned, incomingCount: incomingCount };
  }

  function clearImportErrorUi() {
    const errEl = document.getElementById("notes-import-error");
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
  }

  function showImportErrorUi(msg) {
    const errEl = document.getElementById("notes-import-error");
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove("hidden");
    }
  }

  function renderImportConfirmUi() {
    const box = document.getElementById("notes-import-confirm");
    if (!box) return;
    const pending = state.pendingImport;
    if (!pending) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }

    const currentCount = countSavedNotes();
    const overlapNote = pending.overlapCount > 0
      ? "（うち同一仮説ID " + pending.overlapCount + "件あり）"
      : "";

    box.innerHTML =
      '<p class="import-confirm-title">インポート内容の確認</p>' +
      '<p class="import-confirm-summary" id="notes-import-summary"><strong>現在 ' + escapeHtml(String(currentCount)) + '件 → ファイル ' + escapeHtml(String(pending.incomingCount)) + '件</strong>' + escapeHtml(overlapNote) + '</p>' +
      '<p class="muted-text mb-8">ファイル: ' + escapeHtml(pending.fileName || "JSON") + '（実行前のメモは1世代スナップショット保持されます）</p>' +
      '<div class="import-mode-group" role="radiogroup" aria-label="インポート方法の選択">' +
        '<label class="import-mode-option">' +
          '<input type="radio" name="notes-import-mode" value="merge" checked>' +
          '<span><strong>マージ（推奨）</strong>：既存メモを残し追加（重複IDは新しい更新日時を優先、同日時等はファイル側優先）</span>' +
        '</label>' +
        '<label class="import-mode-option">' +
          '<input type="radio" name="notes-import-mode" value="overwrite">' +
          '<span><strong>上書き</strong>：現在の' + escapeHtml(String(currentCount)) + '件をファイル内容（' + escapeHtml(String(pending.incomingCount)) + '件）で全置換</span>' +
        '</label>' +
      '</div>' +
      '<div class="btn-group mt-12">' +
        '<button type="button" class="btn btn-secondary" id="btn-notes-import-cancel">キャンセル</button>' +
        '<button type="button" class="btn btn-primary" id="btn-notes-import-exec">この内容でインポートを実行</button>' +
      '</div>';
    box.classList.remove("hidden");

    const cancelBtn = document.getElementById("btn-notes-import-cancel");
    if (cancelBtn) {
      cancelBtn.addEventListener("click", function () {
        state.pendingImport = null;
        renderImportConfirmUi();
        showToast("インポートをキャンセルしました");
      });
    }
    const execBtn = document.getElementById("btn-notes-import-exec");
    if (execBtn) {
      execBtn.addEventListener("click", function () {
        const selected = box.querySelector('input[name="notes-import-mode"]:checked');
        const mode = selected && selected.value === "overwrite" ? "overwrite" : "merge";
        executePendingNotesImport(mode);
      });
    }
  }

  function renderImportUndoBox() {
    const box = document.getElementById("notes-import-undo-box");
    if (!box) return;
    const snap = state.settings && state.settings.importUndoSnapshot;
    if (!snap || !snap.notes || typeof snap.notes !== "object") {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    const timeText = formatShortMonthDayTime(snap.savedAt);
    const modeLabel = snap.mode === "overwrite" ? "上書き" : "マージ";
    box.innerHTML =
      '<div class="notice-card">' +
        '<p class="notice-title">直前のインポート実行前スナップショット（1世代保持）</p>' +
        '<p class="notice-note mb-8">' + escapeHtml(timeText ? timeText + " の" : "") + escapeHtml(modeLabel) + 'インポート前の状態（' + escapeHtml(String(snap.prevCount || 0)) + '件）に戻せます。</p>' +
        '<button type="button" class="btn btn-secondary" id="btn-notes-import-undo">直前のインポートを元に戻す（Undo）</button>' +
      '</div>';
    box.classList.remove("hidden");
    const undoBtn = document.getElementById("btn-notes-import-undo");
    if (undoBtn) {
      undoBtn.addEventListener("click", undoLastNotesImport);
    }
  }

  function executePendingNotesImport(mode) {
    const pending = state.pendingImport;
    if (!pending) return;

    // Preserve 1-generation pre-import snapshot in msl_v254_settings
    const snapshotNotes = JSON.parse(JSON.stringify(state.notes || {}));
    const prevCount = countSavedNotes();

    let nextNotes;
    if (mode === "overwrite") {
      nextNotes = JSON.parse(JSON.stringify(pending.cleaned));
    } else {
      nextNotes = JSON.parse(JSON.stringify(state.notes || {}));
      Object.keys(pending.cleaned).forEach(function (k) {
        const incoming = pending.cleaned[k];
        const existing = nextNotes[k];
        const existingNonEmpty = existing && (existing.decision || (typeof existing.memo === "string" && existing.memo.trim()) || existing.nextDate || (Array.isArray(existing.checked) && existing.checked.length > 0));
        if (!existingNonEmpty) {
          nextNotes[k] = JSON.parse(JSON.stringify(incoming));
          return;
        }
        const existingTs = existing.updatedAt ? Date.parse(existing.updatedAt) : NaN;
        const incomingTs = incoming.updatedAt ? Date.parse(incoming.updatedAt) : NaN;
        if (!Number.isNaN(existingTs) && !Number.isNaN(incomingTs) && existingTs > incomingTs) {
          // Existing is strictly newer
          return;
        }
        nextNotes[k] = JSON.parse(JSON.stringify(incoming));
      });
    }

    if (!state.settings || typeof state.settings !== "object") state.settings = {};
    state.settings.importUndoSnapshot = {
      savedAt: new Date().toISOString(),
      mode: mode,
      prevCount: prevCount,
      afterCount: countNonEmptyNotesInMap(nextNotes),
      notes: snapshotNotes
    };
    saveJsonStorage(STORAGE_KEYS.settings, state.settings);

    state.notes = nextNotes;
    saveJsonStorage(STORAGE_KEYS.notes, state.notes);
    state.pendingImport = null;
    clearImportErrorUi();

    refreshViewsAfterNoteChange();

    const modeLabel = mode === "overwrite" ? "上書き" : "マージ";
    showToast("訪問メモを" + modeLabel + "インポートしました（計" + countSavedNotes() + "件）", {
      undoLabel: "元に戻す",
      duration: 30000,
      onUndo: undoLastNotesImport
    });
  }

  function undoLastNotesImport() {
    const snap = state.settings && state.settings.importUndoSnapshot;
    if (!snap || !snap.notes || typeof snap.notes !== "object") {
      showToast("元に戻せるインポート履歴がありません");
      return;
    }
    state.notes = JSON.parse(JSON.stringify(snap.notes));
    saveJsonStorage(STORAGE_KEYS.notes, state.notes);
    delete state.settings.importUndoSnapshot;
    saveJsonStorage(STORAGE_KEYS.settings, state.settings);
    refreshViewsAfterNoteChange();
    showToast("インポート前の訪問メモ（" + countSavedNotes() + "件）に復元しました");
  }

  function handleNotesImportText(rawText, fileName) {
    clearImportErrorUi();
    const res = parseAndValidateNotesJsonText(rawText);
    if (!res.ok) {
      state.pendingImport = null;
      renderImportConfirmUi();
      showImportErrorUi("インポートできません：" + res.error);
      showToast("インポート中止：" + res.error);
      return false;
    }
    const overlapCount = Object.keys(res.cleaned).filter(function (k) {
      const n = state.notes[k];
      return Boolean(n && (n.decision || (typeof n.memo === "string" && n.memo.trim()) || n.nextDate || (Array.isArray(n.checked) && n.checked.length > 0)));
    }).length;
    state.pendingImport = {
      fileName: fileName || "選択ファイル",
      cleaned: res.cleaned,
      incomingCount: res.incomingCount,
      overlapCount: overlapCount
    };
    renderImportConfirmUi();
    return true;
  }

  function importNotesJsonFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      handleNotesImportText(String(reader.result || ""), file.name || "選択ファイル");
    };
    reader.onerror = function () {
      state.pendingImport = null;
      renderImportConfirmUi();
      showImportErrorUi("ファイルの読み込みに失敗しました。");
      showToast("ファイルの読み込みに失敗しました");
    };
    reader.readAsText(file);
  }

  /* ==========================================================================
     14. Accessible Modal Dialogs (Council Detail, Proposal Detail + Memo, Bid Detail)
     ========================================================================== */
  function formatTimeHHMM(dateOrIso) {
    const d = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso || Date.now());
    if (Number.isNaN(d.getTime())) return "";
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function updateAutosaveStatus(text, isSaving) {
    const el = document.getElementById("modal-autosave-status");
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("is-saving", Boolean(isSaving));
  }

  function refreshViewsAfterNoteChange() {
    if (state.route.view === "proposals") renderProposals();
    if (state.route.view === "city") renderCityDetail(state.route.cityId);
    if (state.route.view === "home") renderHome();
    if (state.route.view === "maintenance") renderMaintenance();
  }

  function persistCurrentProposalNote(options) {
    if (state.debounceTimers.memo) {
      window.clearTimeout(state.debounceTimers.memo);
      state.debounceTimers.memo = null;
    }
    if (!state.modal.open || state.modal.type !== "proposal" || !state.modal.itemId) {
      state.modal.memoDirty = false;
      return false;
    }
    const propId = state.modal.itemId;
    const draft = captureProposalModalDraft();
    if (!draft) {
      state.modal.memoDirty = false;
      return false;
    }
    const opts = options || {};
    const memoVal = opts.trimMemo ? draft.memo.trim() : draft.memo;
    const isEmpty = !draft.decision && !memoVal.trim() && !draft.nextDate && draft.checked.length === 0;
    const nowIso = new Date().toISOString();

    if (isEmpty) {
      if (state.notes[propId]) {
        delete state.notes[propId];
        saveJsonStorage(STORAGE_KEYS.notes, state.notes);
        refreshViewsAfterNoteChange();
        updateAutosaveStatus("保存済み " + formatTimeHHMM(nowIso), false);
      } else {
        updateAutosaveStatus("", false);
      }
      state.modal.memoDirty = false;
      return true;
    }

    state.notes[propId] = {
      decision: draft.decision,
      memo: memoVal,
      nextDate: draft.nextDate,
      checked: draft.checked,
      updatedAt: nowIso
    };
    saveJsonStorage(STORAGE_KEYS.notes, state.notes);
    state.modal.memoDirty = false;
    refreshViewsAfterNoteChange();
    updateAutosaveStatus("保存済み " + formatTimeHHMM(nowIso), false);
    return true;
  }

  function flushPendingMemoAutosave() {
    if (state.debounceTimers.memo || state.modal.memoDirty) {
      persistCurrentProposalNote({ trimMemo: false });
    }
  }

  function captureProposalModalDraft() {
    if (!state.modal.open || state.modal.type !== "proposal") return null;
    const selectedChip = document.querySelector('#modal-decision-chips [aria-pressed="true"]');
    const checked = [];
    document.querySelectorAll('#modal-check-questions input[type="checkbox"]').forEach(function (cb) {
      if (cb.checked) {
        const qId = cb.getAttribute("data-q-id");
        if (qId) checked.push(qId);
      }
    });
    const memoEl = document.getElementById("modal-memo-text");
    const dateEl = document.getElementById("modal-next-date");
    if (!memoEl && !dateEl && !selectedChip) return null;
    return {
      decision: selectedChip ? selectedChip.getAttribute("data-dec-id") : "",
      memo: memoEl ? memoEl.value : "",
      nextDate: dateEl ? dateEl.value : "",
      checked: checked
    };
  }

  function getModalBackLabel() {
    if (state.modal.stack.length === 0) return "";
    const prev = state.modal.stack[state.modal.stack.length - 1];
    if (prev.type === "proposal") return "← 仮説へ戻る";
    if (prev.type === "bid") return "← 入札へ戻る";
    return "← 議会へ戻る";
  }

  function pushCurrentModalToStack() {
    if (!state.modal.open || !state.modal.type || !state.modal.itemId) return;
    flushPendingMemoAutosave();
    const titleEl = document.getElementById("modal-title");
    const entry = {
      type: state.modal.type,
      itemId: state.modal.itemId,
      cityId: state.modal.cityId,
      label: titleEl ? titleEl.textContent : "",
      draftNote: state.modal.type === "proposal" ? captureProposalModalDraft() : null
    };
    const top = state.modal.stack[state.modal.stack.length - 1];
    if (top && top.type === entry.type && top.itemId === entry.itemId) {
      state.modal.stack[state.modal.stack.length - 1] = entry;
    } else {
      state.modal.stack.push(entry);
    }
  }

  function updateModalBackBar() {
    const bar = document.getElementById("modal-back-bar");
    const btn = document.getElementById("btn-modal-back");
    const ctx = document.getElementById("modal-back-context");
    if (!bar || !btn) return;
    if (state.modal.stack.length === 0) {
      bar.classList.add("hidden");
      if (ctx) ctx.textContent = "";
      return;
    }
    const prev = state.modal.stack[state.modal.stack.length - 1];
    btn.textContent = getModalBackLabel();
    if (ctx) {
      const shortLabel = prev.label && prev.label.length > 26
        ? prev.label.slice(0, 26) + "…"
        : (prev.label || "");
      ctx.textContent = shortLabel;
    }
    bar.classList.remove("hidden");
  }

  function pushModalHistoryEntry(depth) {
    state.modal.historyDepth = depth;
    if (window.history && window.history.pushState) {
      try {
        const curHash = getNormalizedHash(window.location.hash || state.nav.currentHash);
        window.history.pushState(
          { navId: state.nav.currentId, hash: curHash, modal: depth },
          "",
          window.location.hash || curHash
        );
      } catch (e) {
        // ignore
      }
    }
  }

  function popModalStack(opts) {
    const options = opts || {};
    const fromPopstate = Boolean(options.fromPopstate);
    flushPendingMemoAutosave();
    if (state.modal.stack.length === 0) {
      closeModal(options);
      return;
    }
    const prevDepth = state.modal.historyDepth;
    state.modal.historyDepth = Math.max(0, prevDepth - 1);
    const prev = state.modal.stack.pop();
    if (prev.type === "proposal") {
      openProposalDetailModal(prev.itemId, { fromStack: true, draftNote: prev.draftNote });
    } else if (prev.type === "bid") {
      openBidDetailModal(prev.itemId, { fromStack: true });
    } else if (prev.type === "council") {
      openCouncilDetailModal(prev.itemId, prev.cityId, false, { fromStack: true });
    }
    if (!fromPopstate && prevDepth > 0 && window.history && typeof window.history.back === "function") {
      try {
        window.history.back();
      } catch (e) {
        // ignore
      }
    }
  }

  function renderRelatedProposalsSectionHtml(proposals) {
    if (!Array.isArray(proposals) || proposals.length === 0) {
      return '<div class="modal-section">' +
        '<h3 class="modal-section-title">関連する営業仮説</h3>' +
        '<p class="muted-text">この記録に紐付けられた営業仮説はありません。</p>' +
      '</div>';
    }
    return '<div class="modal-section">' +
      '<h3 class="modal-section-title">関連する営業仮説（' + escapeHtml(String(proposals.length)) + '件）</h3>' +
      '<div class="evidence-list">' +
      proposals.map(function (p) {
        return '<div class="evidence-item">' +
          '<div class="badge-row">' +
            '<span class="badge badge-info">' + escapeHtml(getCityName(p.cityId)) + '</span>' +
            renderProposalStateBadge(p) +
          '</div>' +
          '<p class="evidence-item-title">' + escapeHtml(p.title || "無題") + '</p>' +
          '<p class="evidence-item-meta">対象部署: ' + escapeHtml(p.targetDept || "未記載") + '</p>' +
          '<div class="evidence-item-actions">' +
            '<button type="button" class="btn btn-secondary" data-modal-open-proposal="' + escapeHtml(p.id) + '">この営業仮説を見る</button>' +
          '</div>' +
        '</div>';
      }).join("") +
      '</div>' +
    '</div>';
  }

  function openModal(eyebrow, title, bodyHtml, footerHtml, modalOpts) {
    const backdrop = document.getElementById("app-modal");
    const sheet = document.getElementById("modal-sheet");
    const eyebrowEl = document.getElementById("modal-eyebrow");
    const titleEl = document.getElementById("modal-title");
    const bodyEl = document.getElementById("modal-body");
    const footerEl = document.getElementById("modal-footer");

    if (!state.modal.open) {
      state.modal.lastFocus = document.activeElement;
    }
    state.modal.open = true;

    if (modalOpts && modalOpts.pushHistory) {
      pushModalHistoryEntry(state.modal.stack.length + 1);
    }

    updateModalBackBar();
    if (eyebrowEl) eyebrowEl.textContent = eyebrow || "";
    if (titleEl) titleEl.textContent = title || "";
    if (bodyEl) {
      bodyEl.innerHTML = bodyHtml || "";
      bodyEl.scrollTop = 0;
    }
    if (footerEl) {
      const leftBtnHtml = state.modal.stack.length > 0
        ? '<button type="button" class="btn btn-secondary btn-modal-footer-back" id="btn-modal-footer-back" data-modal-back="1">' + escapeHtml(getModalBackLabel()) + '</button>'
        : '<button type="button" class="btn btn-secondary btn-modal-footer-close" data-modal-close>閉じる</button>';
      footerEl.innerHTML = leftBtnHtml + (footerHtml || "");
      footerEl.classList.remove("hidden");
    }

    if (backdrop) backdrop.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    if (sheet) sheet.focus();
  }

  function closeModal(opts) {
    const options = opts || {};
    const fromPopstate = Boolean(options.fromPopstate);
    const skipHistorySync = Boolean(options.skipHistorySync);
    flushPendingMemoAutosave();
    if (state.debounceTimers.memo) {
      window.clearTimeout(state.debounceTimers.memo);
      state.debounceTimers.memo = null;
    }
    state.modal.memoDirty = false;
    const prevDepth = state.modal.historyDepth;
    const backdrop = document.getElementById("app-modal");
    if (backdrop) backdrop.classList.add("hidden");
    document.body.style.overflow = "";
    state.modal.reqSeq += 1;
    state.modal.open = false;
    state.modal.type = "";
    state.modal.itemId = "";
    state.modal.cityId = "";
    state.modal.stack = [];
    state.modal.historyDepth = 0;
    updateModalBackBar();
    if (state.modal.lastFocus && typeof state.modal.lastFocus.focus === "function") {
      try {
        state.modal.lastFocus.focus();
      } catch (e) {
        // ignore if element detached
      }
    }
    state.modal.lastFocus = null;

    if (!fromPopstate && !skipHistorySync && prevDepth > 0 && window.history) {
      try {
        if (prevDepth === 1 && typeof window.history.back === "function") {
          window.history.back();
        } else if (typeof window.history.go === "function") {
          window.history.go(-prevDepth);
        }
      } catch (e) {
        // ignore
      }
    }
  }

  async function openCouncilDetailModal(itemId, cityId, forceRetry, opts) {
    const options = opts || {};
    const wasOpen = state.modal.open;
    const shouldPushHistory = !options.fromStack && !forceRetry && (!wasOpen || Boolean(options.pushCurrent));
    if (options.pushCurrent) {
      pushCurrentModalToStack();
    } else if (!options.fromStack && !forceRetry) {
      state.modal.stack = [];
    }

    const indexItems = (state.data.councilIndex && state.data.councilIndex.items) || [];
    const baseItem = indexItems.find(function (it) { return it.id === itemId; });
    const resolvedCityId = cityId || (baseItem && baseItem.cityId) || "";

    const reqToken = ++state.modal.reqSeq;
    state.modal.type = "council";
    state.modal.itemId = itemId;
    state.modal.cityId = resolvedCityId;

    const eyebrow = getCityName(resolvedCityId) + " / 議会詳細";
    const title = (baseItem && baseItem.theme) || "議会詳細";

    // Show loading modal first if not cached
    let pushedHistory = false;
    const cached = state.councilDetails[resolvedCityId];
    if (!cached || cached.status !== "loaded" || forceRetry) {
      openModal(
        eyebrow,
        title,
        '<div class="loading-card"><p>' + escapeHtml(getCityName(resolvedCityId)) + 'の議会詳細データを取得しています...</p></div>',
        "",
        { pushHistory: shouldPushHistory }
      );
      pushedHistory = shouldPushHistory;
    }

    const detailEntry = await loadCityCouncilDetail(resolvedCityId, Boolean(forceRetry));
    // Guard against modal having been closed or switched while fetching
    if (state.modal.reqSeq !== reqToken) {
      return;
    }

    const detailItem = detailEntry.status === "loaded" ? detailEntry.map.get(itemId) : null;
    const item = (baseItem && detailItem) ? Object.assign({}, baseItem, detailItem) : (detailItem || baseItem);

    if (!item) {
      openModal(
        eyebrow,
        "記録が見つかりません",
        '<p class="muted-text">指定された議会記録が見つかりませんでした。</p>',
        "",
        { pushHistory: shouldPushHistory && !pushedHistory }
      );
      return;
    }

    let bodyHtml = "";

    // Status + basic metadata
    bodyHtml +=
      '<div class="badge-row">' +
        (item.closed === "withdrawn" ? '<span class="badge badge-closed">答弁なし（取り下げ等）</span>' : renderCouncilStatusBadge(item.status)) +
        '<span class="tag">' + escapeHtml(formatMeetingDate(item.meetingDate)) + '</span>' +
        '<span class="tag">' + escapeHtml(item.session || formatSessionKey(item.sessionKey)) + '</span>' +
      '</div>';

    if (isWithdrawnCouncil(item)) {
      bodyHtml +=
        '<div class="notice-card">' +
          '<p class="notice-note">この質問は取り下げ・取り消し・取り止め等により答弁が存在しません（未確認件数には含めません）。</p>' +
        '</div>';
    } else if (item.status !== "confirmed") {
      bodyHtml +=
        '<div class="notice-card">' +
          '<p class="notice-note">この記録の確認状況は <strong>' + escapeHtml((COUNCIL_STATUS_META[item.status] && COUNCIL_STATUS_META[item.status].short) || "未確認") + '</strong>（' + escapeHtml((COUNCIL_STATUS_META[item.status] && COUNCIL_STATUS_META[item.status].desc) || "未確認あり") + '）です。答弁本文や実施決定を断定せず、出典を確認してください。</p>' +
        '</div>';
    }

    // Error block for failed city JSON fetch (does not break app; retry button for this city only)
    if (detailEntry.status === "error") {
      bodyHtml +=
        '<div class="alert-box alert-error">' +
          '<p class="alert-title">' + escapeHtml(getCityName(resolvedCityId)) + 'の詳細JSON取得に失敗しました</p>' +
          '<p class="mb-8">' + escapeHtml(detailEntry.error) + '（一覧データのみ表示しています）</p>' +
          '<button type="button" class="btn btn-secondary" id="btn-retry-council-detail">この自治体の詳細を再試行</button>' +
        '</div>';
    }

    // Question & Answer summary
    bodyHtml +=
      '<div class="modal-section">' +
        '<h3 class="modal-section-title">質問・答弁要約</h3>' +
        '<div class="kv-list">' +
          '<div class="kv-item"><p class="kv-label">質問要約</p><p class="kv-value">' + escapeHtml(item.questionSummary || "未記載") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">答弁要約</p><p class="kv-value">' + escapeHtml(item.answerSummary || "未記載") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">進捗</p><p class="kv-value">' + escapeHtml(formatProgressDisplay(item.progressBucket, item.progress)) + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">関連分野</p><p class="kv-value">' + ((item.pascoFields || []).map(function (f) { return '<span class="tag">' + escapeHtml(f) + '</span>'; }).join(" ") || "未設定") + '</p></div>' +
        '</div>' +
      '</div>';

    // Detail-only fields
    if (detailItem) {
      const factsHtml = Array.isArray(detailItem.facts) && detailItem.facts.length
        ? '<ul class="bullet-list">' + detailItem.facts.map(function (f) { return '<li>' + escapeHtml(f) + '</li>'; }).join("") + '</ul>'
        : '<p class="muted-text">記載なし</p>';

      const unknownsHtml = Array.isArray(detailItem.unknowns) && detailItem.unknowns.length
        ? '<ul class="bullet-list">' + detailItem.unknowns.map(function (u) { return '<li>' + escapeHtml(u) + '</li>'; }).join("") + '</ul>'
        : '<p class="muted-text">記載なし</p>';

      bodyHtml +=
        '<div class="modal-section">' +
          '<h3 class="modal-section-title">答弁者・姿勢・種別</h3>' +
          '<div class="kv-list">' +
            '<div class="kv-item"><p class="kv-label">答弁者</p><p class="kv-value">' + escapeHtml(detailItem.answererRole || "未確認") + '</p></div>' +
            '<div class="kv-item"><p class="kv-label">市の姿勢</p><p class="kv-value">' + escapeHtml(detailItem.stance || "未確認") + '</p></div>' +
            '<div class="kv-item"><p class="kv-label">種別</p><p class="kv-value">' + escapeHtml(detailItem.category || "general-question") + '</p></div>' +
          '</div>' +
        '</div>' +
        '<div class="modal-section">' +
          '<h3 class="modal-section-title">確認済み事実</h3>' +
          factsHtml +
        '</div>' +
        '<div class="modal-section">' +
          '<h3 class="modal-section-title">未確認事項</h3>' +
          unknownsHtml +
        '</div>' +
        '<div class="modal-section">' +
          '<h3 class="modal-section-title">公式出典</h3>' +
          '<div class="kv-list">' +
            '<div class="kv-item"><p class="kv-label">出典名</p><p class="kv-value">' + escapeHtml(detailItem.sourceTitle || "未記載") + '</p></div>' +
            '<div class="kv-item"><p class="kv-label">出典URL</p><p class="kv-value">' + renderExternalLink(detailItem.officialUrl, detailItem.sourceTitle || detailItem.officialUrl, "", "council", detailItem) + '</p></div>' +
            '<div class="kv-item"><p class="kv-label">取得日時</p><p class="kv-value">' + escapeHtml(detailItem.retrievedAt || "未記載") + '</p></div>' +
          '</div>' +
        '</div>';
    }

    // Backlinks to related sales proposals
    const relatedProps = state.backlinks.councilToProposals.get(item.id) || [];
    bodyHtml += renderRelatedProposalsSectionHtml(relatedProps);

    openModal(eyebrow, item.theme || "議会詳細", bodyHtml, "", {
      pushHistory: shouldPushHistory && !pushedHistory
    });

    const retryBtn = document.getElementById("btn-retry-council-detail");
    if (retryBtn) {
      retryBtn.addEventListener("click", function () {
        openCouncilDetailModal(itemId, resolvedCityId, true, { fromStack: true });
      });
    }
  }

  function renderProposalEvidenceSectionHtml(p) {
    const refs = (p && p.evidenceRefs) || { plans: [], budgets: [], bids: [], councils: [] };
    const counts = getProposalEvidenceCounts(p);
    const freshness = getProposalFreshness(p);

    let html = '<div class="modal-section" id="modal-evidence-section" data-proposal-section="evidence">' +
      '<h3 class="modal-section-title">根拠と原典（計' + escapeHtml(String(counts.total)) + '件・カテゴリ別に展開）</h3>';

    if (freshness.isStale) {
      const fParts = [];
      if (freshness.staleDetails.length > 0) {
        fParts.push("更新原典: " + freshness.staleDetails.join("・"));
      }
      if (freshness.openReviewItems.length > 0) {
        fParts.push("見直しキュー未処理 " + freshness.openReviewItems.length + "件" + (freshness.hasOrderedRisk ? "（既発注化要注意）" : ""));
      }
      html += '<div class="notice-card mb-8">' +
        '<p class="notice-note"><strong>要再確認:</strong> 最終確認日（' + escapeHtml(freshness.baseDate || "未記載") + '）以降に参照原典の更新があります。' + escapeHtml(fParts.join(" ／ ")) + '</p>' +
      '</div>';
    }

    html += '<div class="evidence-accordion-stack">';

    // 1. Plans (initially closed)
    const planRefs = Array.isArray(refs.plans) ? refs.plans : [];
    html += '<details class="disclosure evidence-disclosure" data-evidence-category="plans">' +
      '<summary class="evidence-disclosure-summary">' +
        '<span>計画・施政方針</span>' +
        '<span class="meta-pill">' + escapeHtml(String(planRefs.length)) + '件</span>' +
      '</summary>' +
      '<div class="disclosure-body">';
    if (planRefs.length === 0) {
      html += '<p class="muted-text">紐付けられた計画根拠はありません。</p>';
    } else {
      const planKeyLabels = PLAN_KEY_LABELS;
      html += '<div class="evidence-list">' +
        planRefs.map(function (pref) {
          const found = findPlanByRef(pref);
          if (!found) {
            return '<div class="evidence-item"><p class="evidence-item-meta">参照先未確認: ' + escapeHtml(pref) + '</p></div>';
          }
          const kLabel = planKeyLabels[found.key] || found.key;
          const sec = found.section || {};
          const src = findPlanSourceForRef(p, pref);
          const isMayorPolicy = found.key === "mayorPolicy";
          const pageUrl = safeHttpUrl(sec.url);
          const rawPdfUrl = safeHttpUrl((src && src.pdfUrl) || sec.pdfUrl);
          const hasPinnedPage = !isMayorPolicy && Boolean(src && typeof src.pdfPage === "number" && Number.isInteger(src.pdfPage) && src.pdfPage >= 1);
          const pdfPageLabel = hasPinnedPage ? formatPdfPageBadgeText(src) : "";
          const pinnedPdfUrl = hasPinnedPage && rawPdfUrl ? buildPdfPageUrl(rawPdfUrl, src.pdfPage) : "";

          let badgeHtml = '<span class="tag">' + escapeHtml(kLabel) + '</span>';
          if (isMayorPolicy) {
            badgeHtml += renderPolicyStatusBadge(sec.status);
          } else {
            badgeHtml += renderSpecificityBadge(pageUrl || rawPdfUrl, "plans");
          }
          if (isMayorPolicy) {
            if (!pageUrl && !rawPdfUrl) {
              badgeHtml += '<span class="badge badge-spec-none">公式URL未登録</span>';
            }
          } else if (hasPinnedPage && pinnedPdfUrl) {
            badgeHtml += '<span class="badge badge-pdf-page">' + escapeHtml(pdfPageLabel) + '</span>';
          } else if (!pageUrl && !rawPdfUrl) {
            badgeHtml += '<span class="badge badge-spec-none">公式URL未登録</span>';
          } else {
            badgeHtml += '<span class="badge badge-warn">ページ未特定</span>';
          }

          let titleText = kLabel;
          let metaText = "";
          if (isMayorPolicy) {
            titleText = sec.officialTitle || kLabel;
            metaText = sec.publishedDate || "";
          } else if (found.key === "masterPlanPeriods") {
            titleText = "目標年次: " + (sec.targetYear || "未確認") + " / 改定作業: " + (sec.revisionWorkPeriod || "未確認");
            metaText = "";
          } else {
            titleText = sec.title || kLabel;
            metaText = sec.summary || "";
          }

          const linkList = [];
          if (pinnedPdfUrl) {
            linkList.push(
              '<span class="source-link-wrap">' +
                '<a href="' + escapeHtml(pinnedPdfUrl) + '" target="_blank" rel="noopener noreferrer" class="pdf-page-link">' + escapeHtml(pdfPageLabel) + '</a>' +
                renderSpecificityBadge(pinnedPdfUrl, "plans") +
              '</span>'
            );
          } else if (rawPdfUrl && rawPdfUrl !== pageUrl) {
            const pdfLabel = isMayorPolicy ? "公式PDF" : "公式PDF（ページ未特定）";
            linkList.push(renderExternalLink(rawPdfUrl, pdfLabel, "", "plans"));
          }
          if (pageUrl) {
            const pageLabel = isMayorPolicy ? (sec.officialTitle || "施政方針ページ") : (kLabel + "公式ページ");
            linkList.push(renderExternalLink(pageUrl, pageLabel, "", "plans"));
          }

          let sourceDetailHtml = "";
          if (src && (src.quote || src.note)) {
            sourceDetailHtml = '<div class="plan-source-box">' +
              (src.quote ? '<p class="plan-source-quote">「' + escapeHtml(src.quote) + '」</p>' : "") +
              (src.note ? '<p class="plan-source-note">' + escapeHtml(src.note) + '</p>' : "") +
            '</div>';
          } else if (!isMayorPolicy && !hasPinnedPage) {
            sourceDetailHtml = '<div class="plan-source-box"><p class="plan-source-note">ページ未特定</p></div>';
          }

          return '<div class="evidence-item">' +
            '<div class="badge-row">' + badgeHtml + '</div>' +
            '<p class="evidence-item-title">' + escapeHtml(titleText) + '</p>' +
            (metaText ? '<p class="evidence-item-meta">' + escapeHtml(metaText) + '</p>' : "") +
            sourceDetailHtml +
            '<div class="evidence-item-actions">' +
              (linkList.length
                ? linkList.join(" ")
                : '<span class="muted-text">公式URL未登録</span>') +
            '</div>' +
            renderVerificationNoteDisclosure(sec.verificationNote) +
          '</div>';
        }).join("") +
      '</div>';
    }
    html += '</div></details>';

    // 2. Budgets (initially closed)
    const budgetRefs = Array.isArray(refs.budgets) ? refs.budgets : [];
    html += '<details class="disclosure evidence-disclosure" data-evidence-category="budgets">' +
      '<summary class="evidence-disclosure-summary">' +
        '<span>予算</span>' +
        '<span class="meta-pill">' + escapeHtml(String(budgetRefs.length)) + '件</span>' +
      '</summary>' +
      '<div class="disclosure-body">';
    if (budgetRefs.length === 0) {
      html += '<p class="muted-text">紐付けられた予算根拠はありません（該当予算未確認または別事業）。</p>';
    } else {
      html += '<div class="evidence-list">' +
        budgetRefs.map(function (bref) {
          const b = findBudgetByCityId(bref);
          if (!b) {
            return '<div class="evidence-item"><p class="evidence-item-meta">参照先未確認: ' + escapeHtml(bref) + '</p></div>';
          }
          return '<div class="evidence-item">' +
            '<div class="badge-row">' + renderBudgetStatusBadge(b.status) + '<span class="tag">' + escapeHtml(b.budgetType || "区分未確認") + '</span>' + renderSpecificityBadge(b.officialUrl, "budgets", b) + '</div>' +
            '<p class="evidence-item-title">' + escapeHtml(b.title || "予算概要未記載") + '</p>' +
            '<p class="evidence-item-meta">金額記載: <strong>' + escapeHtml(b.amount || "未確認") + '</strong> ／ 部署: ' + escapeHtml(b.dept || "未確認") + '</p>' +
            '<div class="evidence-item-actions">' +
              (safeHttpUrl(b.officialUrl)
                ? renderExternalLink(b.officialUrl, "公式予算資料", "", "budgets", b)
                : '<span class="muted-text">予算原典URL未整備</span>') +
            '</div>' +
            renderBudgetSourcesAndItemsHtml(b, p.id) +
          '</div>';
        }).join("") +
      '</div>';
    }
    html += '</div></details>';

    // 3. Bids (initially closed)
    const bidRefs = Array.isArray(refs.bids) ? refs.bids : [];
    html += '<details class="disclosure evidence-disclosure" data-evidence-category="bids">' +
      '<summary class="evidence-disclosure-summary">' +
        '<span>入札</span>' +
        '<span class="meta-pill">' + escapeHtml(String(bidRefs.length)) + '件</span>' +
      '</summary>' +
      '<div class="disclosure-body">';
    if (bidRefs.length === 0) {
      html += '<p class="muted-text">紐付けられた公開入札記録はありません。</p>';
    } else {
      html += '<div class="evidence-list">' +
        bidRefs.map(function (bref) {
          const b = findBidByRef(bref, p.cityId);
          if (!b) {
            return '<div class="evidence-item"><p class="evidence-item-meta">参照先未確認: ' + escapeHtml(bref) + '</p></div>';
          }
          const isPortal = classifyUrlSpecificity(b.officialUrl, "bids", b) === "portal";
          const portalBtn = isPortal ? renderBidPortalCopyButton(b, "管理番号コピー＋ポータルを開く") : "";
          return '<div class="evidence-item">' +
            '<div class="badge-row">' +
              '<span class="tag">管理番号: ' + escapeHtml(b.controlNo) + '</span>' +
              '<span class="tag">' + escapeHtml(b.openDate || "開札日未確認") + '</span>' +
              renderSpecificityBadge(b.officialUrl, "bids", b) +
            '</div>' +
            '<p class="evidence-item-title">' + escapeHtml(b.title || "案件名未記載") + '</p>' +
            '<p class="evidence-item-meta">落札者: ' + escapeHtml(b.winner || "未確認") + ' ／ 金額: ' + escapeHtml(formatBidAmount(b.amount)) + '（' + escapeHtml(b.priceBasis || "区分未確認") + '）</p>' +
            '<div class="evidence-item-actions">' +
              '<button type="button" class="btn btn-secondary" data-modal-open-bid="' + escapeHtml(b.recordKey || b.controlNo) + '">入札詳細を見る</button>' +
              (portalBtn || renderExternalLink(b.officialUrl, "原典を開く", "", "bids", b)) +
            '</div>' +
          '</div>';
        }).join("") +
      '</div>';
    }
    html += '</div></details>';

    // 4. Councils (initially closed)
    const councilRefs = Array.isArray(refs.councils) ? refs.councils : [];
    html += '<details class="disclosure evidence-disclosure" data-evidence-category="councils">' +
      '<summary class="evidence-disclosure-summary">' +
        '<span>議会記録</span>' +
        '<span class="meta-pill">' + escapeHtml(String(councilRefs.length)) + '件</span>' +
      '</summary>' +
      '<div class="disclosure-body">';
    if (councilRefs.length === 0) {
      html += '<p class="muted-text">直接該当する議会記録の紐付けはありません。</p>';
    } else {
      html += '<div class="evidence-list">' +
        councilRefs.map(function (cid) {
          const c = findCouncilIndexById(cid);
          if (!c) {
            return '<div class="evidence-item"><p class="evidence-item-meta">参照先未確認: 議会ID ' + escapeHtml(cid) + '</p></div>';
          }
          return '<div class="evidence-item">' +
            '<div class="badge-row">' +
              (c.closed === "withdrawn" ? '<span class="badge badge-closed">答弁なし（取り下げ等）</span>' : renderCouncilStatusBadge(c.status)) +
              '<span class="tag">' + escapeHtml(formatMeetingDate(c.meetingDate)) + '</span>' +
              '<span class="tag">' + escapeHtml(formatSessionKey(c.sessionKey)) + '</span>' +
            '</div>' +
            '<p class="evidence-item-title">' + escapeHtml(c.theme || "テーマ未記載") + '</p>' +
            '<p class="evidence-item-meta">進捗: ' + escapeHtml(formatProgressDisplay(c.progressBucket, c.progress)) + '</p>' +
            '<div class="evidence-item-actions">' +
              '<button type="button" class="btn btn-secondary" data-modal-open-council="' + escapeHtml(c.id) + '" data-city-id="' + escapeHtml(c.cityId) + '">議会詳細・原典を見る</button>' +
            '</div>' +
          '</div>';
        }).join("") +
      '</div>';
    }
    html += '</div></details>';

    html += '</div></div>';
    return html;
  }

  function openProposalDetailModal(proposalId, opts) {
    const options = opts || {};
    const wasOpen = state.modal.open;
    const shouldPushHistory = !options.fromStack && (!wasOpen || Boolean(options.pushCurrent));
    if (options.pushCurrent) {
      pushCurrentModalToStack();
    } else if (!options.fromStack) {
      state.modal.stack = [];
    }

    const items = (state.data.proposals && state.data.proposals.items) || [];
    const p = items.find(function (x) { return x.id === proposalId; });
    if (!p) return;

    state.modal.type = "proposal";
    state.modal.itemId = p.id;
    state.modal.cityId = p.cityId;

    const ordered = isOrderedProposal(p);
    const savedNote = state.notes[p.id] || { decision: "", memo: "", nextDate: "", checked: [] };
    const note = options.draftNote ? options.draftNote : savedNote;
    const currentDecision = normalizeDecisionId(note.decision);
    const checkQuestions = normalizeCheckQuestions(p);
    const migratedChecked = migrateCheckedArrayForProposal(p, note.checked);
    const checkedSet = new Set(migratedChecked.checked);

    let bodyHtml = "";

    // ① 既発注アラート・担当課
    bodyHtml += '<div class="modal-section-group" data-proposal-section="alert-dept">';
    if (ordered) {
      bodyHtml +=
        '<div class="alert-box alert-ordered">' +
          '<p class="alert-title">既発注・フォロー案件（新規提案候補から除外）</p>' +
          '<p class="notice-note">この案件は既に落札・発注済みのため、新規提案候補として扱わず保守・次工程フォローとして管理します。</p>' +
        '</div>';
    }

    bodyHtml +=
      '<div class="badge-row mb-8">' +
        '<span class="badge badge-info">' + escapeHtml(getCityName(p.cityId)) + '</span>' +
        renderProposalStateBadge(p) +
        renderConfidenceBadge(p.confidence) +
        (p.policyBasis && p.policyBasis.status ? renderPolicyStatusBadge(p.policyBasis.status) : "") +
      '</div>';

    bodyHtml += renderProposalSummary30Html(p, "modal");

    bodyHtml +=
      '<div class="modal-section">' +
        '<h3 class="modal-section-title">担当課・関連サービス</h3>' +
        '<div class="kv-list">' +
          '<div class="kv-item"><p class="kv-label">対象部署（担当課）</p><p class="kv-value"><strong>' + escapeHtml(p.targetDept || "未記載") + '</strong></p></div>' +
          '<div class="kv-item"><p class="kv-label">関連サービス</p><p class="kv-value">' + ((p.services || []).map(function (s) { return '<span class="tag">' + escapeHtml(s) + '</span>'; }).join(" ") || "未記載") + '</p></div>' +
          (Array.isArray(p.keywords) && p.keywords.length ? '<div class="kv-item"><p class="kv-label">キーワード</p><p class="kv-value">' + p.keywords.map(function (k) { return '<span class="tag">' + escapeHtml(k) + '</span>'; }).join(" ") + '</p></div>' : "") +
        '</div>' +
      '</div>';
    bodyHtml += '</div>';

    // ② ヒアリング確認事項
    bodyHtml +=
      '<div class="modal-section" id="modal-questions-section" data-proposal-section="questions">' +
        '<h3 class="modal-section-title">ヒアリング確認事項（全' + escapeHtml(String(checkQuestions.length)) + '問・チェック自動保存）</h3>' +
        (checkQuestions.length
          ? '<div id="modal-check-questions">' +
            checkQuestions.map(function (q, idx) {
              const checkedAttr = checkedSet.has(q.id) ? " checked" : "";
              return '<label class="check-question-item">' +
                '<input type="checkbox" data-q-id="' + escapeHtml(q.id) + '" data-q-idx="' + idx + '"' + checkedAttr + '>' +
                '<span>' + escapeHtml(q.text) + '</span>' +
              '</label>';
            }).join("") +
            '</div>'
          : '<p class="muted-text">記載なし</p>') +
      '</div>';

    // ③ なぜ今か（＋政策根拠・未確認事項）
    const unknowns = Array.isArray(p.unknowns) ? p.unknowns : [];
    bodyHtml +=
      '<div class="modal-section" id="modal-why-now-section" data-proposal-section="why-now">' +
        '<h3 class="modal-section-title">なぜ今か・政策根拠</h3>' +
        '<div class="kv-list">' +
          '<div class="kv-item"><p class="kv-label">計画・DX</p><p class="kv-value">' + escapeHtml(p.whyNow && p.whyNow.planDx || "未記載") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">予算・入札</p><p class="kv-value">' + escapeHtml(p.whyNow && p.whyNow.budgetBid || "未記載") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">方針要約</p><p class="kv-value">' + escapeHtml(p.policyBasis && p.policyBasis.policySummary || "未記載") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">仮説との接続根拠</p><p class="kv-value">' + escapeHtml(p.policyBasis && p.policyBasis.connectionNote || "未記載") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">代表公式出典</p><p class="kv-value">' + renderExternalLink(p.officialUrl, p.officialUrl, "", "proposals") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">未確認事項</p>' +
            (unknowns.length
              ? '<ul class="bullet-list">' + unknowns.map(function (u) { return '<li>' + escapeHtml(u) + '</li>'; }).join("") + '</ul>'
              : '<p class="muted-text">記載なし</p>') +
          '</div>' +
        '</div>' +
        renderVerificationNoteDisclosure(p.internalNote, "補足注記（データ確認メモ）") +
      '</div>';

    // ④ 根拠と原典（カテゴリ別折りたたみ・初期閉）
    bodyHtml += renderProposalEvidenceSectionHtml(p);

    // ⑤ 訪問メモ (saved in msl_v254_user_notes)
    bodyHtml +=
      '<div class="modal-section" id="modal-memo-section" data-proposal-section="memo">' +
        '<div class="modal-section-head-row">' +
          '<h3 class="modal-section-title">訪問メモ（端末内保存 / 既存キー互換）</h3>' +
          '<span id="modal-autosave-status" class="autosave-status" aria-live="polite"></span>' +
        '</div>' +
        '<p class="muted-text mb-8">※ 公開情報と営業判断のみ記録してください。個人情報・社内機密は入力しないでください。</p>' +
        '<div class="field-label">営業判断</div>' +
        '<div class="decision-chips" id="modal-decision-chips" role="group" aria-label="営業判断の選択">' +
          DECISION_OPTIONS.map(function (d) {
            const pressed = currentDecision === d.id ? "true" : "false";
            return '<button type="button" class="chip-btn" data-dec-id="' + escapeHtml(d.id) + '" aria-pressed="' + pressed + '">' + escapeHtml(d.label) + '</button>';
          }).join("") +
        '</div>' +
        '<div class="mb-8">' +
          '<label for="modal-next-date" class="field-label">次回確認日</label>' +
          '<input type="date" id="modal-next-date" class="text-input" value="' + escapeHtml(note.nextDate || "") + '">' +
        '</div>' +
        '<div>' +
          '<label for="modal-memo-text" class="field-label">メモ</label>' +
          '<textarea id="modal-memo-text" class="textarea-input" placeholder="ヒアリング結果や次回アクション（個人情報・機密は入力しない）">' + escapeHtml(note.memo || "") + '</textarea>' +
        '</div>' +
        '<div class="memo-danger-zone">' +
          '<button type="button" class="btn btn-danger-outline" id="btn-note-clear">この案件のメモを消去</button>' +
          '<div id="note-clear-confirm" class="confirm-inline hidden" role="alertdialog" aria-labelledby="note-clear-confirm-msg">' +
            '<p id="note-clear-confirm-msg" class="confirm-inline-msg">この案件の訪問メモを消去しますか？</p>' +
            '<div class="btn-group">' +
              '<button type="button" class="btn btn-secondary" id="btn-note-clear-cancel">キャンセル</button>' +
              '<button type="button" class="btn btn-danger" id="btn-note-clear-exec">消去を確定</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';

    const footerHtml =
      '<button type="button" class="btn btn-primary" id="btn-note-save">訪問メモを保存</button>';

    openModal(getCityName(p.cityId) + " / 営業仮説", p.title, bodyHtml, footerHtml, {
      pushHistory: shouldPushHistory
    });

    if (savedNote && savedNote.updatedAt) {
      const savedTime = formatTimeHHMM(savedNote.updatedAt);
      if (savedTime) updateAutosaveStatus("保存済み " + savedTime, false);
    }

    // Auto-save: check questions (immediate)
    const checkBoxWrap = document.getElementById("modal-check-questions");
    if (checkBoxWrap) {
      checkBoxWrap.addEventListener("change", function (ev) {
        if (ev.target && ev.target.type === "checkbox") {
          persistCurrentProposalNote({ trimMemo: false });
        }
      });
    }

    // Wire decision chips (immediate auto-save)
    const chipsBox = document.getElementById("modal-decision-chips");
    if (chipsBox) {
      chipsBox.addEventListener("click", function (ev) {
        const btn = ev.target.closest("[data-dec-id]");
        if (!btn) return;
        const wasPressed = btn.getAttribute("aria-pressed") === "true";
        chipsBox.querySelectorAll("[data-dec-id]").forEach(function (b) {
          b.setAttribute("aria-pressed", "false");
        });
        if (!wasPressed) {
          btn.setAttribute("aria-pressed", "true");
        }
        persistCurrentProposalNote({ trimMemo: false });
      });
    }

    // Auto-save: next confirmation date (immediate)
    const nextDateEl = document.getElementById("modal-next-date");
    if (nextDateEl) {
      const onDateChange = function () {
        persistCurrentProposalNote({ trimMemo: false });
      };
      nextDateEl.addEventListener("change", onDateChange);
      nextDateEl.addEventListener("input", onDateChange);
    }

    // Auto-save: memo textarea (300ms debounce + blur/pagehide/visibilitychange)
    const memoTextEl = document.getElementById("modal-memo-text");
    if (memoTextEl) {
      memoTextEl.addEventListener("input", function () {
        state.modal.memoDirty = true;
        updateAutosaveStatus("保存中...", true);
        if (state.debounceTimers.memo) {
          window.clearTimeout(state.debounceTimers.memo);
        }
        state.debounceTimers.memo = window.setTimeout(function () {
          persistCurrentProposalNote({ trimMemo: false });
        }, 300);
      });
      memoTextEl.addEventListener("blur", function () {
        flushPendingMemoAutosave();
      });
    }

    const saveBtn = document.getElementById("btn-note-save");
    if (saveBtn) {
      saveBtn.addEventListener("click", function () {
        persistCurrentProposalNote({ trimMemo: true });
        closeModal();
        showToast("訪問メモを端末内に保存しました");
      });
    }

    const clearBtn = document.getElementById("btn-note-clear");
    const confirmBox = document.getElementById("note-clear-confirm");
    const cancelBtn = document.getElementById("btn-note-clear-cancel");
    const execBtn = document.getElementById("btn-note-clear-exec");

    if (clearBtn && confirmBox) {
      clearBtn.addEventListener("click", function () {
        const hasSaved = Boolean(state.notes[p.id]);
        const memoEl = document.getElementById("modal-memo-text");
        const dateEl = document.getElementById("modal-next-date");
        const selectedChip = document.querySelector('#modal-decision-chips [aria-pressed="true"]');
        const anyChecked = Boolean(document.querySelector('#modal-check-questions input[type="checkbox"]:checked'));
        const hasDraft = Boolean(
          (memoEl && memoEl.value.trim()) ||
          (dateEl && dateEl.value) ||
          selectedChip ||
          anyChecked
        );
        if (!hasSaved && !hasDraft) {
          showToast("消去する訪問メモがありません");
          return;
        }
        clearBtn.classList.add("hidden");
        confirmBox.classList.remove("hidden");
        if (cancelBtn) cancelBtn.focus();
      });
    }

    if (cancelBtn && clearBtn && confirmBox) {
      cancelBtn.addEventListener("click", function () {
        confirmBox.classList.add("hidden");
        clearBtn.classList.remove("hidden");
        clearBtn.focus();
      });
    }

    if (execBtn) {
      execBtn.addEventListener("click", function () {
        if (state.debounceTimers.memo) {
          window.clearTimeout(state.debounceTimers.memo);
          state.debounceTimers.memo = null;
        }
        state.modal.memoDirty = false;
        const backup = state.notes[p.id] ? JSON.parse(JSON.stringify(state.notes[p.id])) : null;
        delete state.notes[p.id];
        saveJsonStorage(STORAGE_KEYS.notes, state.notes);
        refreshViewsAfterNoteChange();
        closeModal();
        if (backup) {
          showToast("この案件の訪問メモを消去しました", {
            undoLabel: "元に戻す",
            duration: 7000,
            onUndo: function () {
              state.notes[p.id] = backup;
              saveJsonStorage(STORAGE_KEYS.notes, state.notes);
              refreshViewsAfterNoteChange();
              showToast("訪問メモを元に戻しました");
            }
          });
        } else {
          showToast("入力中のメモをクリアしました");
        }
      });
    }
  }

  function renderBidDetailModalBodyHtml(b, detailState, detailError) {
    const participants = Array.isArray(b.participants) ? b.participants : [];
    const expectedCount = typeof b.participantsCount === "number" ? b.participantsCount : participants.length;
    let partHtml = '<p class="muted-text">この案件の応札者一覧データは未収録です。</p>';
    if (detailState === "loading") {
      partHtml = '<p class="muted-text">応札参加者・検証注記を読み込んでいます...</p>';
    } else if (detailState === "error") {
      partHtml =
        '<div class="alert-box alert-error">' +
          '<p>入札詳細データ（応札者・検証注記）を取得できませんでした（' + escapeHtml(detailError || "通信エラー") + '）。</p>' +
          '<button type="button" class="btn btn-secondary mt-8" id="btn-retry-bid-detail">再試行</button>' +
        '</div>';
    } else if (participants.length > 0) {
      partHtml =
        '<div class="table-scroll">' +
          '<table class="data-table">' +
            '<thead><tr><th>応札者</th><th class="num">金額（記載値）</th><th>結果</th></tr></thead>' +
            '<tbody>' +
            participants.map(function (pt) {
              const badge = pt.isWinner
                ? '<span class="badge badge-confirmed">' + escapeHtml(pt.status || "落札") + '</span>'
                : '<span class="tag">' + escapeHtml(pt.status || "応札") + '</span>';
              return '<tr>' +
                '<td>' + escapeHtml(pt.name || "未記載") + '</td>' +
                '<td class="num">' + escapeHtml(formatBidAmount(pt.amount)) + '</td>' +
                '<td>' + badge + '</td>' +
              '</tr>';
            }).join("") +
            '</tbody>' +
          '</table>' +
        '</div>';
    }

    const isPortal = classifyUrlSpecificity(b.officialUrl, "bids", b) === "portal";
    const portalCopyBtn = isPortal ? renderBidPortalCopyButton(b, "管理番号 " + b.controlNo + " をコピー＋ポータルを開く") : "";
    const portalGuideHtml = isPortal && b.controlNo
      ? '<div class="mt-8">' + portalCopyBtn + '</div>' +
        '<div class="portal-guide-box">' +
          '<p><strong>電子入札ポータル検索ガイド（ポータルトップ止まり案件）</strong></p>' +
          '<p>1. 上のボタンで管理番号 <code>' + escapeHtml(b.controlNo) + '</code> をコピーしてポータルを開きます。</p>' +
          '<p>2. 区分: <strong>' + escapeHtml(b.category || "未確認") + '</strong> ／ 自治体: <strong>' + escapeHtml(getCityName(b.cityId)) + '</strong> ／ 開札日: <strong>' + escapeHtml(b.openDate || "未確認") + '</strong> で検索してください。</p>' +
        '</div>'
      : "";

    const qualityWarnHtml = (b.deletionRecommended || b.dataQualityFlag)
      ? '<div class="alert-box alert-error">' +
          '<p class="alert-title">実在未確認・要判断フラグ付きレコード</p>' +
          '<p class="notice-note">公式再調査で実在未確認または類似別案件のみ確認されたレコードです。営業仮説の根拠には紐付けていません。</p>' +
          renderVerificationNoteDisclosure(b.verificationNote || b.deletionReason, "データ検証注記") +
        '</div>'
      : "";

    const verificationNoteHtml = !(b.deletionRecommended || b.dataQualityFlag)
      ? renderVerificationNoteDisclosure(b.verificationNote)
      : "";

    const verifMeta = getBidVerificationMeta(b.verificationStatus);
    const unverifiedCalloutHtml = (b.verificationStatus === "UNVERIFIED" && !(b.deletionRecommended || b.dataQualityFlag))
      ? '<div class="alert-box alert-warn">' +
          '<p class="alert-title">原票未照合レコード</p>' +
          '<p class="notice-note">このレコードは原票PDF・電子入札詳細との照合が未完了です。営業仮説の根拠には紐付けていません。確定事実として扱う前に公式出典を確認してください。</p>' +
        '</div>'
      : "";

    const validSources = (detailState === "loaded" && Array.isArray(b.sources))
      ? b.sources.filter(function (s) { return s && typeof s === "object" && safeHttpUrl(s.url); })
      : [];
    const sourcesListHtml = validSources.length > 0
      ? '<div class="kv-item"><p class="kv-label">公式出典一覧（sources・' + escapeHtml(String(validSources.length)) + '件）</p>' +
          '<ul class="bullet-list">' +
            validSources.map(function (s) {
              const sLabel = s.label || s.title || s.url;
              return '<li>' + renderExternalLink(s.url, sLabel, "", "bids", { sources: [s] }) + '</li>';
            }).join("") +
          '</ul>' +
        '</div>'
      : "";

    const relatedProps = (getBidKey(b) && state.backlinks.bidToProposals.get(getBidKey(b))) || [];
    const shownCount = detailState === "loaded" ? participants.length : expectedCount;

    return (
      qualityWarnHtml +
      unverifiedCalloutHtml +
      '<div class="badge-row">' +
        '<span class="badge badge-info">' + escapeHtml(getCityName(b.cityId)) + '</span>' +
        '<span class="tag">' + escapeHtml(b.openDate || "開札日未確認") + '</span>' +
        '<span class="tag">' + escapeHtml(b.category || "区分未確認") + '</span>' +
        '<span class="badge ' + escapeHtml(verifMeta.cls || "badge-unknown") + '">' + escapeHtml(verifMeta.label) + '</span>' +
        renderSpecificityBadge(b.officialUrl, "bids", b) +
      '</div>' +
      '<div class="modal-section">' +
        '<h3 class="modal-section-title">入札結果詳細</h3>' +
        '<div class="kv-list">' +
          '<div class="kv-item"><p class="kv-label">管理番号 / 識別キー</p><p class="kv-value">' + escapeHtml(b.controlNo || "未記載") + (b.projectNo ? '（案件番号: ' + escapeHtml(b.projectNo) + '）' : '') + ' / ' + escapeHtml(b.recordKey || "") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">発注部署</p><p class="kv-value">' + escapeHtml(b.office || "未確認") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">落札者</p><p class="kv-value"><strong>' + escapeHtml(b.winner || "未確認") + '</strong></p></div>' +
          '<div class="kv-item"><p class="kv-label">法人番号</p><p class="kv-value">' + escapeHtml(b.winnerCorpNo || "未記載") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">金額（記載値・換算なし）</p><p class="kv-value"><strong>' + escapeHtml(formatBidAmount(b.amount)) + '</strong> <span class="tag">' + escapeHtml(formatAmountBasis(b.amountBasis)) + '</span></p></div>' +
          '<div class="kv-item"><p class="kv-label">税・価格区分</p><p class="kv-value">' + escapeHtml(b.priceBasis || "未確認") + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">契約状況</p><p class="kv-value">' + escapeHtml(formatContractStatus(b.contractStatus)) + '</p></div>' +
          '<div class="kv-item"><p class="kv-label">出典URL</p><p class="kv-value">' + renderExternalLink(b.officialUrl, b.officialUrl, "", "bids", b) + '</p>' + portalGuideHtml + '</div>' +
          sourcesListHtml +
        '</div>' +
      '</div>' +
      '<div class="modal-section">' +
        '<h3 class="modal-section-title">応札参加者（' + escapeHtml(String(shownCount)) + '者）</h3>' +
        partHtml +
      '</div>' +
      renderRelatedProposalsSectionHtml(relatedProps) +
      verificationNoteHtml
    );
  }

  function openBidDetailModal(bidKey, opts) {
    const options = opts || {};
    const wasOpen = state.modal.open;
    const shouldPushHistory = !options.fromStack && (!wasOpen || Boolean(options.pushCurrent));
    if (options.pushCurrent) {
      pushCurrentModalToStack();
    } else if (!options.fromStack) {
      state.modal.stack = [];
    }

    const baseBid = findBidByRef(bidKey);
    if (!baseBid) return;

    const modalItemId = baseBid.recordKey || baseBid.controlNo || bidKey;
    state.modal.type = "bid";
    state.modal.itemId = modalItemId;
    state.modal.cityId = baseBid.cityId;

    const hasInlineDetails = Array.isArray(baseBid.participants);
    const detEntry = state.bidDetails[baseBid.cityId];
    const isLoaded = hasInlineDetails || Boolean(detEntry && detEntry.status === "loaded");
    const mergedNow = isLoaded ? getMergedBidRecord(baseBid) : baseBid;

    const bodyHtml = renderBidDetailModalBodyHtml(
      mergedNow,
      isLoaded ? "loaded" : "loading",
      ""
    );

    openModal(getCityName(baseBid.cityId) + " / 入札詳細", baseBid.title || "入札詳細", bodyHtml, "", {
      pushHistory: shouldPushHistory
    });

    if (!isLoaded && baseBid.cityId) {
      const bindRetryAndRefresh = function (forceRetry) {
        loadCityBidDetail(baseBid.cityId, forceRetry).then(function (entry) {
          if (!state.modal.open || state.modal.type !== "bid" || state.modal.itemId !== modalItemId) {
            return;
          }
          const bodyEl = document.getElementById("modal-body");
          if (!bodyEl) return;
          if (entry && entry.status === "loaded") {
            bodyEl.innerHTML = renderBidDetailModalBodyHtml(getMergedBidRecord(baseBid), "loaded", "");
          } else {
            bodyEl.innerHTML = renderBidDetailModalBodyHtml(baseBid, "error", entry && entry.error);
            const retryBtn = document.getElementById("btn-retry-bid-detail");
            if (retryBtn) {
              retryBtn.addEventListener("click", function () {
                bodyEl.innerHTML = renderBidDetailModalBodyHtml(baseBid, "loading", "");
                bindRetryAndRefresh(true);
              });
            }
          }
        });
      };
      bindRetryAndRefresh(false);
    }
  }

  /* ==========================================================================
     15. Event Wiring
     ========================================================================== */
  function bindEvents() {
    // Brand home button
    const brandBtn = document.getElementById("btn-brand-home");
    if (brandBtn) {
      brandBtn.addEventListener("click", function () {
        navigateToHash("#home", false);
      });
    }

    // Desktop & Mobile tab buttons
    document.querySelectorAll("[data-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const tab = btn.getAttribute("data-tab");
        if (tab === "council") {
          navigateToHash(buildHash("council", state.councilFilter), false);
        } else if (tab === "proposals") {
          navigateToHash(buildHash("proposals", state.proposalFilter), false);
        } else if (tab === "bids") {
          navigateToHash(buildHash("bids", state.bidFilter), false);
        } else {
          navigateToHash("#" + tab, false);
        }
      });
    });

    // City back button (returns to home with scroll restoration)
    const cityBack = document.getElementById("btn-city-back");
    if (cityBack) {
      cityBack.addEventListener("click", function () {
        if (state.nav.prevView === "home" && state.nav.currentId > 1 && window.history && window.history.length > 1) {
          window.history.back();
        } else {
          const savedHomeY = state.nav.scrollByRoute["#home"] || 0;
          navigateToHash("#home", false, { scrollMode: "restore", scrollY: savedHomeY });
        }
      });
    }

    // Activity navigation & controls (点検タブ <-> 更新アクティビティ)
    const maintToActivity = document.getElementById("btn-maint-to-activity");
    if (maintToActivity) {
      maintToActivity.addEventListener("click", function (ev) {
        ev.preventDefault();
        navigateToHash(buildHash("activity", state.activityFilter), false);
      });
    }
    const activityBack = document.getElementById("btn-activity-back");
    if (activityBack) {
      activityBack.addEventListener("click", function () {
        if (state.nav.prevView === "maintenance" && state.nav.currentId > 1 && window.history && window.history.length > 1) {
          window.history.back();
        } else {
          const savedMaintY = state.nav.scrollByRoute["#maintenance"] || 0;
          navigateToHash("#maintenance", false, { scrollMode: "restore", scrollY: savedMaintY });
        }
      });
    }
    const activityCitySel = document.getElementById("activity-city");
    if (activityCitySel) {
      activityCitySel.addEventListener("change", readActivityControlsAndSyncUrl);
    }
    const activitySortGroup = document.getElementById("activity-sort-group");
    if (activitySortGroup) {
      activitySortGroup.addEventListener("click", function (ev) {
        const btn = ev.target.closest("[data-activity-sort]");
        if (!btn) return;
        const mode = btn.getAttribute("data-activity-sort");
        state.activityFilter.sort = normalizeActivitySortMode(mode);
        readActivityControlsAndSyncUrl();
      });
    }

    // Delegated clicks inside main content
    const mainEl = document.getElementById("main-content");
    if (mainEl) {
      mainEl.addEventListener("click", function (ev) {
        const cityBtn = ev.target.closest("[data-open-city]");
        if (cityBtn) {
          const cid = cityBtn.getAttribute("data-open-city");
          navigateToHash(buildHash("city", null, cid), false);
          return;
        }
        const scrollBtn = ev.target.closest("[data-scroll-target]");
        if (scrollBtn) {
          const targetId = scrollBtn.getAttribute("data-scroll-target");
          const accId = scrollBtn.getAttribute("data-open-accordion");
          if (accId) {
            const accEl = document.getElementById(accId);
            if (accEl && accEl.tagName === "DETAILS") {
              accEl.open = true;
            }
          }
          const targetEl = targetId ? document.getElementById(targetId) : null;
          if (targetEl && typeof targetEl.scrollIntoView === "function") {
            targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
          }
          return;
        }
        const navBtn = ev.target.closest("[data-nav-hash]");
        if (navBtn) {
          navigateToHash(navBtn.getAttribute("data-nav-hash"), false);
          return;
        }
        const councilBtn = ev.target.closest("[data-open-council]");
        if (councilBtn) {
          openCouncilDetailModal(
            councilBtn.getAttribute("data-open-council"),
            councilBtn.getAttribute("data-city-id"),
            false
          );
          return;
        }
        const propBtn = ev.target.closest("[data-open-proposal]");
        if (propBtn) {
          openProposalDetailModal(propBtn.getAttribute("data-open-proposal"));
          return;
        }
        const bidBtn = ev.target.closest("[data-open-bid]");
        if (bidBtn) {
          openBidDetailModal(bidBtn.getAttribute("data-open-bid"));
          return;
        }
        const portalCopyBtn = ev.target.closest("[data-copy-open-bid-portal]");
        if (portalCopyBtn) {
          handleCopyAndOpenBidPortal(
            portalCopyBtn.getAttribute("data-control-no"),
            portalCopyBtn.getAttribute("data-portal-url"),
            portalCopyBtn.getAttribute("data-bid-category")
          );
          return;
        }
        const offlineSaveBtn = ev.target.closest("[data-offline-save-all]");
        if (offlineSaveBtn) {
          saveAllCitiesOffline();
          return;
        }
        const pkRetryBtn = ev.target.closest("#btn-maint-pk-retry");
        if (pkRetryBtn) {
          loadProductKeywords(true);
        }
      });
    }

    // Council filters & IME-friendly search
    const councilForm = document.getElementById("council-filter-form");
    if (councilForm) {
      councilForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        readCouncilControlsAndSyncUrl();
      });
    }
    const councilQ = document.getElementById("council-q");
    if (councilQ) {
      councilQ.addEventListener("compositionstart", function () { state.ime.council = true; });
      councilQ.addEventListener("compositionend", function () {
        state.ime.council = false;
        readCouncilControlsAndSyncUrl();
      });
      councilQ.addEventListener("input", function () {
        if (state.ime.council) return;
        if (state.debounceTimers.council) window.clearTimeout(state.debounceTimers.council);
        state.debounceTimers.council = window.setTimeout(readCouncilControlsAndSyncUrl, 120);
      });
    }
    ["council-city", "council-session", "council-status", "council-field", "council-progress"].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.addEventListener("change", readCouncilControlsAndSyncUrl);
    });
    const councilReset = document.getElementById("btn-council-reset");
    if (councilReset) {
      councilReset.addEventListener("click", function () {
        ["council-city", "council-session", "council-status", "council-field", "council-progress", "council-q"].forEach(function (id) {
          const el = document.getElementById(id);
          if (el) el.value = "";
        });
        state.councilFilter.sort = COUNCIL_SORT_DEFAULT;
        readCouncilControlsAndSyncUrl();
      });
    }
    const councilSortGroup = document.getElementById("council-sort-group");
    if (councilSortGroup) {
      councilSortGroup.addEventListener("click", function (ev) {
        const btn = ev.target.closest("[data-council-sort]");
        if (!btn) return;
        const mode = btn.getAttribute("data-council-sort");
        state.councilFilter.sort = mode === "newest" ? "newest" : COUNCIL_SORT_DEFAULT;
        readCouncilControlsAndSyncUrl();
      });
    }
    const councilMore = document.getElementById("btn-council-more");
    if (councilMore) {
      councilMore.addEventListener("click", function () {
        state.councilLimit += COUNCIL_PAGE_SIZE;
        renderCouncilResults();
      });
    }

    // Proposal filters
    ["prop-city", "prop-state"].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.addEventListener("change", readProposalControlsAndSyncUrl);
    });
    const propReset = document.getElementById("btn-prop-reset");
    if (propReset) {
      propReset.addEventListener("click", function () {
        ["prop-city", "prop-state"].forEach(function (id) {
          const el = document.getElementById(id);
          if (el) el.value = "";
        });
        readProposalControlsAndSyncUrl();
      });
    }

    // Bid filters & IME-friendly search
    const bidForm = document.getElementById("bid-filter-form");
    if (bidForm) {
      bidForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        readBidControlsAndSyncUrl();
      });
    }
    const bidQ = document.getElementById("bid-q");
    if (bidQ) {
      bidQ.addEventListener("compositionstart", function () { state.ime.bid = true; });
      bidQ.addEventListener("compositionend", function () {
        state.ime.bid = false;
        readBidControlsAndSyncUrl();
      });
      bidQ.addEventListener("input", function () {
        if (state.ime.bid) return;
        if (state.debounceTimers.bid) window.clearTimeout(state.debounceTimers.bid);
        state.debounceTimers.bid = window.setTimeout(readBidControlsAndSyncUrl, 120);
      });
    }
    ["bid-city", "bid-category", "bid-verification"].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.addEventListener("change", readBidControlsAndSyncUrl);
    });
    const bidReset = document.getElementById("btn-bid-reset");
    if (bidReset) {
      bidReset.addEventListener("click", function () {
        ["bid-city", "bid-category", "bid-verification", "bid-q"].forEach(function (id) {
          const el = document.getElementById(id);
          if (el) el.value = "";
        });
        readBidControlsAndSyncUrl();
      });
    }
    const bidsMore = document.getElementById("btn-bids-more");
    if (bidsMore) {
      bidsMore.addEventListener("click", function () {
        state.bidLimit += BID_PAGE_SIZE;
        renderBids();
      });
    }

    // Maintenance controls
    const diagBtn = document.getElementById("btn-run-diag");
    if (diagBtn) diagBtn.addEventListener("click", runSelfDiagnostics);
    const diagAllBtn = document.getElementById("btn-diag-load-all");
    if (diagAllBtn) diagAllBtn.addEventListener("click", loadAllCouncilDetailsAndDiagnose);
    const specAllBtn = document.getElementById("btn-spec-load-all");
    if (specAllBtn) specAllBtn.addEventListener("click", loadAllCouncilDetailsAndDiagnose);

    const copyMdBtn = document.getElementById("btn-notes-copy-md");
    if (copyMdBtn) copyMdBtn.addEventListener("click", exportNotesMarkdown);
    const dlJsonBtn = document.getElementById("btn-notes-dl-json");
    if (dlJsonBtn) dlJsonBtn.addEventListener("click", downloadNotesJson);

    const copilotDlBtn = document.getElementById("btn-copilot-dl-md");
    if (copilotDlBtn) {
      copilotDlBtn.addEventListener("click", function () {
        const sel = document.getElementById("copilot-export-city");
        handleCopilotMdExport("download", sel ? sel.value : "");
      });
    }
    const copilotCopyBtn = document.getElementById("btn-copilot-copy-md");
    if (copilotCopyBtn) {
      copilotCopyBtn.addEventListener("click", function () {
        const sel = document.getElementById("copilot-export-city");
        handleCopilotMdExport("copy", sel ? sel.value : "");
      });
    }
    const pkForm = document.getElementById("maint-pk-search-form");
    if (pkForm) {
      pkForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        applyProductKeywordsSearch();
      });
    }
    const pkSearch = document.getElementById("maint-pk-search");
    if (pkSearch) {
      pkSearch.addEventListener("compositionstart", function () { state.ime.productKeywords = true; });
      pkSearch.addEventListener("compositionend", function () {
        state.ime.productKeywords = false;
        applyProductKeywordsSearch();
      });
      pkSearch.addEventListener("input", function () {
        if (state.ime.productKeywords) return;
        if (state.debounceTimers.productKeywords) window.clearTimeout(state.debounceTimers.productKeywords);
        state.debounceTimers.productKeywords = window.setTimeout(applyProductKeywordsSearch, 100);
      });
      pkSearch.addEventListener("change", applyProductKeywordsSearch);
    }
    const pkClear = document.getElementById("btn-maint-pk-clear");
    if (pkClear) {
      pkClear.addEventListener("click", function () {
        if (pkSearch) pkSearch.value = "";
        if (state.debounceTimers.productKeywords) {
          window.clearTimeout(state.debounceTimers.productKeywords);
          state.debounceTimers.productKeywords = null;
        }
        state.productKeywordsQuery = "";
        renderProductKeywordsSection();
      });
    }
    const pkPriorityFilters = document.getElementById("maint-pk-priority-filters");
    if (pkPriorityFilters) {
      pkPriorityFilters.addEventListener("click", function (ev) {
        const btn = ev.target.closest("[data-pk-priority-filter]");
        if (!btn) return;
        state.productKeywordsPriority = btn.getAttribute("data-pk-priority-filter") || "all";
        renderProductKeywordsSection();
      });
    }
    const propToMaintLink = document.getElementById("link-proposals-to-maintenance");
    if (propToMaintLink) {
      propToMaintLink.addEventListener("click", function (ev) {
        ev.preventDefault();
        navigateToHash("#maintenance", false);
      });
    }
    const importInput = document.getElementById("input-notes-import");
    if (importInput) {
      importInput.addEventListener("change", function (ev) {
        const file = ev.target.files && ev.target.files[0];
        importNotesJsonFile(file);
        ev.target.value = "";
      });
    }

    // Modal controls (header close, back stack, internal cross-links, portal copy, footer close, backdrop, Escape)
    const modalBack = document.getElementById("btn-modal-back");
    if (modalBack) modalBack.addEventListener("click", function () { popModalStack(); });
    const modalClose = document.getElementById("btn-modal-close");
    if (modalClose) modalClose.addEventListener("click", function () { closeModal(); });
    const modalBackdrop = document.getElementById("app-modal");
    if (modalBackdrop) {
      modalBackdrop.addEventListener("click", function (ev) {
        if (ev.target === modalBackdrop) {
          closeModal();
          return;
        }
        if (ev.target.closest("[data-modal-back]")) {
          popModalStack();
          return;
        }
        if (ev.target.closest("[data-modal-close]")) {
          closeModal();
          return;
        }
        const modalBidBtn = ev.target.closest("[data-modal-open-bid]");
        if (modalBidBtn) {
          openBidDetailModal(modalBidBtn.getAttribute("data-modal-open-bid"), { pushCurrent: true });
          return;
        }
        const modalCouncilBtn = ev.target.closest("[data-modal-open-council]");
        if (modalCouncilBtn) {
          openCouncilDetailModal(
            modalCouncilBtn.getAttribute("data-modal-open-council"),
            modalCouncilBtn.getAttribute("data-city-id"),
            false,
            { pushCurrent: true }
          );
          return;
        }
        const modalPropBtn = ev.target.closest("[data-modal-open-proposal]");
        if (modalPropBtn) {
          openProposalDetailModal(modalPropBtn.getAttribute("data-modal-open-proposal"), { pushCurrent: true });
          return;
        }
        const modalPortalCopyBtn = ev.target.closest("[data-copy-open-bid-portal]");
        if (modalPortalCopyBtn) {
          handleCopyAndOpenBidPortal(
            modalPortalCopyBtn.getAttribute("data-control-no"),
            modalPortalCopyBtn.getAttribute("data-portal-url"),
            modalPortalCopyBtn.getAttribute("data-bid-category")
          );
        }
      });
    }
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && state.modal.open) {
        ev.preventDefault();
        closeModal();
      }
    });

    // Scroll tracking & sticky offset sync
    window.addEventListener("scroll", recordCurrentScroll, { passive: true });
    window.addEventListener("resize", updateHeaderHeightVar);

    // Flush pending memo autosave on pagehide / visibilitychange
    window.addEventListener("pagehide", function () {
      flushPendingMemoAutosave();
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") {
        flushPendingMemoAutosave();
      }
    });

    // Centralized History popstate (modal layer back/close + route back/forward with scroll restoration)
    window.addEventListener("popstate", function (ev) {
      const st = ev && ev.state ? ev.state : null;
      const targetHash = getNormalizedHash(window.location.hash);
      const targetModalDepth = st && typeof st.modal === "number" ? st.modal : 0;

      if (state.modal.open) {
        if (targetModalDepth < state.modal.historyDepth) {
          flushPendingMemoAutosave();
          if (targetModalDepth > 0 && state.modal.stack.length > 0) {
            while (state.modal.stack.length > targetModalDepth && state.modal.stack.length > 1) {
              state.modal.stack.pop();
            }
            state.modal.historyDepth = targetModalDepth;
            const prev = state.modal.stack.pop();
            if (prev) {
              if (prev.type === "proposal") {
                openProposalDetailModal(prev.itemId, { fromStack: true, draftNote: prev.draftNote });
              } else if (prev.type === "bid") {
                openBidDetailModal(prev.itemId, { fromStack: true });
              } else if (prev.type === "council") {
                openCouncilDetailModal(prev.itemId, prev.cityId, false, { fromStack: true });
              }
              return;
            }
          }
          closeModal({ fromPopstate: true });
          if (targetHash === state.nav.currentHash) {
            return;
          }
        } else if (targetModalDepth === state.modal.historyDepth && targetHash === state.nav.currentHash) {
          return;
        } else if (targetHash !== state.nav.currentHash) {
          closeModal({ fromPopstate: true });
        }
      } else if (targetModalDepth === 0 && targetHash === state.nav.currentHash && st && st.navId === state.nav.currentId) {
        return;
      }

      let savedY = 0;
      if (st && typeof st.navId === "number") {
        state.nav.currentId = st.navId;
        if (Object.prototype.hasOwnProperty.call(state.nav.scrollByNavId, st.navId)) {
          savedY = state.nav.scrollByNavId[st.navId];
        } else if (Object.prototype.hasOwnProperty.call(state.nav.scrollByRoute, targetHash)) {
          savedY = state.nav.scrollByRoute[targetHash];
        }
      } else {
        state.nav.seq += 1;
        state.nav.currentId = state.nav.seq;
        if (Object.prototype.hasOwnProperty.call(state.nav.scrollByRoute, targetHash)) {
          savedY = state.nav.scrollByRoute[targetHash];
        }
      }
      state.nav.currentHash = targetHash;
      syncRouteFromHash({ scrollMode: "restore", scrollY: savedY });
    });

    // Fallback hashchange (manual URL hash edit or hash-only navigation)
    window.addEventListener("hashchange", function () {
      const targetHash = getNormalizedHash(window.location.hash);
      if (targetHash === state.nav.currentHash) return;
      const st = window.history && window.history.state;
      let scrollMode = "top";
      let savedY = 0;
      if (st && typeof st.navId === "number") {
        state.nav.currentId = st.navId;
        if (Object.prototype.hasOwnProperty.call(state.nav.scrollByNavId, st.navId)) {
          scrollMode = "restore";
          savedY = state.nav.scrollByNavId[st.navId];
        }
      } else {
        state.nav.seq += 1;
        state.nav.currentId = state.nav.seq;
      }
      state.nav.currentHash = targetHash;
      syncRouteFromHash({ scrollMode: scrollMode, scrollY: savedY });
    });
  }

  /* ==========================================================================
     16. Bootstrap
     ========================================================================== */
  document.addEventListener("DOMContentLoaded", function () {
    initHistoryState();
    updateHeaderHeightVar();
    bindEvents();
    // One-tap council presets for one-handed use on the move (toggleable + active state).
    document.querySelectorAll("[data-council-preset]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const preset = btn.getAttribute("data-council-preset");
        const statusEl = document.getElementById("council-status");
        const sessionEl = document.getElementById("council-session");
        const cityEl = document.getElementById("council-city");

        if (preset === "confirmed" && statusEl) {
          statusEl.value = statusEl.value === "confirmed" ? "" : "confirmed";
        }
        if (preset === "latest" && sessionEl) {
          const latestConfirmedSk = getLatestConfirmedSessionKey(cityEl ? cityEl.value : "");
          if (latestConfirmedSk) {
            sessionEl.value = sessionEl.value === latestConfirmedSk ? "" : latestConfirmedSk;
          }
        }
        if (preset === "clear") {
          ["council-q", "council-city", "council-session", "council-status",
           "council-field", "council-progress"].forEach(function (id) {
            const el = document.getElementById(id);
            if (el) el.value = "";
          });
          state.councilFilter.sort = COUNCIL_SORT_DEFAULT;
        }
        readCouncilControlsAndSyncUrl();
      });
    });
    // Offline cache (PWA): last good data stays readable without signal.
    if ("serviceWorker" in navigator &&
        (location.protocol === "https:" || location.hostname === "localhost")) {
      navigator.serviceWorker.register("sw.js").catch(function () {});
    }
    updateOfflineBanner();
    renderOfflineSaveUi();
    window.addEventListener("offline", function () {
      updateOfflineBanner();
      showToast("オフラインです。最後に取得したデータを表示しています。");
    });
    window.addEventListener("online", function () {
      updateOfflineBanner();
      showToast("オンラインに復帰しました");
    });
    if (typeof window !== "undefined") {
      window.PublicEyeActivity = {
        holidayShiftDaysForInterval: holidayShiftDaysForInterval,
        shiftDateIfInHolidayWindow: shiftDateIfInHolidayWindow,
        classifyActivityAlert: classifyActivityAlert,
        buildActivityRows: buildActivityRows,
        sortActivityRows: sortActivityRows,
        summarizeActivityRows: summarizeActivityRows
      };
    }
    loadInitialLayers(false);
  });
})();
