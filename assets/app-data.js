/* Public Eye Data Layer: constants, SafeStorage, state, utilities, data fetching, activity calculation */
(function () {
  "use strict";

  const APP = (typeof window !== "undefined" ? (window.PublicEyeApp = window.PublicEyeApp || {}) : {});

  /* ==========================================================================
     1. Constants & Metadata (single source: config/app-meta.json -> app-meta.js)
     ========================================================================== */
  const APP_META = (typeof window !== "undefined" && window.APP_META) || null;
  if (!APP_META) {
    throw new Error("APP_META is not loaded. Ensure assets/app-meta.js loads before assets/app.js.");
  }
  const SHARED = (typeof window !== "undefined" && window.PublicEyeShared) || null;
  if (!SHARED) {
    throw new Error("PublicEyeShared is not loaded. Ensure assets/app-shared.js loads before assets/app.js.");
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
  const COMPANIES_PAGE_SIZE = 50;
  const COMPANIES_SORT_DEFAULT = "count";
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
      councilSearchHay: new WeakMap(),
      companiesSourceRef: null,
      companiesList: []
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
    homeFy: "",
    councilFilter: { city: "", session: "", status: "", field: "", progress: "", q: "", sort: COUNCIL_SORT_DEFAULT },
    councilLimit: COUNCIL_PAGE_SIZE,
    councilFilterKey: "",
    proposalFilter: { city: "", state: "" },
    bidFilter: { city: "", category: "", verification: "", q: "" },
    bidLimit: BID_PAGE_SIZE,
    bidFilterKey: "",
    companiesFilter: { q: "", sort: COMPANIES_SORT_DEFAULT },
    companiesLimit: COMPANIES_PAGE_SIZE,
    companiesFilterKey: "",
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
      companies: false,
      productKeywords: false
    },
    debounceTimers: {
      council: null,
      bid: null,
      companies: null,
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

  const safeHttpUrl = SHARED.safeHttpUrl;

  const SPECIFICITY_META = APP_META.specificityMeta;

  function classifyUrlSpecificity(url, layer, item) {
    return SHARED.classifyUrlSpecificity(url, layer, item, {
      meta: APP_META,
      budgetItems: (state.data && state.data.budgets && Array.isArray(state.data.budgets.items))
        ? state.data.budgets.items
        : [],
      bidItems: (state.data && state.data.bids && Array.isArray(state.data.bids.items))
        ? state.data.bids.items
        : [],
      councilDetails: state.councilDetails
    });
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

  const findPlanSourceForRef = SHARED.findPlanSourceForRef;
  const buildPdfPageUrl = SHARED.buildPdfPageUrl;
  const formatPdfPageBadgeText = SHARED.formatPdfPageBadgeText;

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

  const formatSessionKey = SHARED.formatSessionKey;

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

  const isOrderedProposal = SHARED.isOrderedProposal;
  const isWithdrawnCouncil = SHARED.isWithdrawnCouncil;
  const getEffectiveCouncilStatus = SHARED.getEffectiveCouncilStatus;

  function getCouncilStatusPriority(item) {
    const eff = getEffectiveCouncilStatus(item);
    if (eff === "confirmed") return 0;
    if (eff === "provisional") return 1;
    if (eff === "unknown") return 2;
    if (eff === "withdrawn") return 3;
    return 4;
  }

  const compareCouncilByDateDesc = SHARED.compareCouncilByDateDesc;
  const sortCouncilByDateDesc = SHARED.sortCouncilByDateDesc;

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

  const parseOpenDateSortKey = SHARED.parseOpenDateSortKey;
  const sortBidsByOpenDateDesc = SHARED.sortBidsByOpenDateDesc;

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

  const formatProgressDisplay = SHARED.formatProgressDisplay;
  const formatBidAmount = SHARED.formatBidAmount;

  function formatContractStatus(status) {
    return SHARED.formatContractStatus(status, APP_META);
  }

  function formatAmountBasis(basis) {
    return SHARED.formatAmountBasis(basis, APP_META);
  }

  function formatExceptionStatus(status) {
    return SHARED.formatExceptionStatus(status, APP_META);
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

  const normalizeCheckQuestions = SHARED.normalizeCheckQuestions;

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
    if (typeof APP.populateStaticFilterOptions === "function") APP.populateStaticFilterOptions();
    if (typeof APP.renderHeaderMeta === "function") APP.renderHeaderMeta();
    renderGenerationMismatchBanner();
    renderLoadErrorBanner();
    if (typeof APP.syncRouteFromHash === "function") APP.syncRouteFromHash({ scrollMode: "keep" });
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
        if (typeof APP.renderMaintenanceSpecificity === "function") APP.renderMaintenanceSpecificity();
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
          if (typeof APP.renderMaintenancePatrolSummary === "function") APP.renderMaintenancePatrolSummary();
        } else if (state.route.view === "activity") {
          if (typeof APP.renderActivity === "function") APP.renderActivity();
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
    if (typeof APP.renderProductKeywordsSection === "function") APP.renderProductKeywordsSection();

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
        if (typeof APP.renderProductKeywordsSection === "function") APP.renderProductKeywordsSection();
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

  const expandBidDetailItem = SHARED.expandBidDetailItem;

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


  Object.assign(APP, {
    APP_META: APP_META,
    CITY_ORDER: CITY_ORDER,
    CITY_ID_SET: CITY_ID_SET,
    STORAGE_KEYS: STORAGE_KEYS,
    DECISION_OPTIONS: DECISION_OPTIONS,
    COUNCIL_STATUS_ORDER: COUNCIL_STATUS_ORDER,
    COUNCIL_SORT_DEFAULT: COUNCIL_SORT_DEFAULT,
    ACTIVITY_SORT_DEFAULT: ACTIVITY_SORT_DEFAULT,
    ACTIVITY_LAYER_DEFS: ACTIVITY_LAYER_DEFS,
    ACTIVITY_ALERT_META: ACTIVITY_ALERT_META,
    COUNCIL_STATUS_META: COUNCIL_STATUS_META,
    PLAN_KEY_LABELS: PLAN_KEY_LABELS,
    BLOCKED_BID_STATUS_SET: BLOCKED_BID_STATUS_SET,
    COUNCIL_PAGE_SIZE: COUNCIL_PAGE_SIZE,
    BID_PAGE_SIZE: BID_PAGE_SIZE,
    COMPANIES_PAGE_SIZE: COMPANIES_PAGE_SIZE,
    COMPANIES_SORT_DEFAULT: COMPANIES_SORT_DEFAULT,
    getFiscalYearFromDate: SHARED.getFiscalYearFromDate,
    getCouncilItemFiscalYear: SHARED.getCouncilItemFiscalYear,
    getBidItemFiscalYear: SHARED.getBidItemFiscalYear,
    formatFiscalYearLabel: SHARED.formatFiscalYearLabel,
    collectAvailableFiscalYears: SHARED.collectAvailableFiscalYears,
    groupCitiesByPrefectureAndRegion: SHARED.groupCitiesByPrefectureAndRegion,
    aggregateCompaniesFromBids: SHARED.aggregateCompaniesFromBids,
    OFFLINE_SAVE_CONCURRENCY: OFFLINE_SAVE_CONCURRENCY,
    APP_EXPORT_SCRIPT_PATH: APP_EXPORT_SCRIPT_PATH,
    PRODUCT_PRIORITY_META: PRODUCT_PRIORITY_META,
    PRODUCT_PRIORITY_RANK: PRODUCT_PRIORITY_RANK,
    SafeStorage: SafeStorage,
    loadJsonStorage: loadJsonStorage,
    saveJsonStorage: saveJsonStorage,
    state: state,
    escapeHtml: escapeHtml,
    safeHttpUrl: safeHttpUrl,
    classifyUrlSpecificity: classifyUrlSpecificity,
    renderSpecificityBadge: renderSpecificityBadge,
    renderExternalLink: renderExternalLink,
    renderBidPortalCopyButton: renderBidPortalCopyButton,
    handleCopyAndOpenBidPortal: handleCopyAndOpenBidPortal,
    getBidKey: getBidKey,
    getBidSearchHay: getBidSearchHay,
    getCouncilSearchHay: getCouncilSearchHay,
    findBidByRef: findBidByRef,
    getProposalEvidenceCounts: getProposalEvidenceCounts,
    findCouncilIndexById: findCouncilIndexById,
    findPlanByRef: findPlanByRef,
    findPlanSourceForRef: findPlanSourceForRef,
    buildPdfPageUrl: buildPdfPageUrl,
    formatPdfPageBadgeText: formatPdfPageBadgeText,
    renderVerificationNoteDisclosure: renderVerificationNoteDisclosure,
    renderPlanSectionMetaAndLinks: renderPlanSectionMetaAndLinks,
    findBudgetByCityId: findBudgetByCityId,
    getProposalFreshness: getProposalFreshness,
    normalizeText: normalizeText,
    splitQueryTokens: splitQueryTokens,
    getCityName: getCityName,
    formatSessionKey: formatSessionKey,
    formatMeetingDate: formatMeetingDate,
    formatCompactDate: formatCompactDate,
    formatPercent: formatPercent,
    isOrderedProposal: isOrderedProposal,
    isWithdrawnCouncil: isWithdrawnCouncil,
    getEffectiveCouncilStatus: getEffectiveCouncilStatus,
    sortCouncilByDateDesc: sortCouncilByDateDesc,
    sortCouncilItems: sortCouncilItems,
    getLatestConfirmedSessionKey: getLatestConfirmedSessionKey,
    sortBidsByOpenDateDesc: sortBidsByOpenDateDesc,
    normalizeDecisionId: normalizeDecisionId,
    getDecisionLabel: getDecisionLabel,
    formatProgressDisplay: formatProgressDisplay,
    formatBidAmount: formatBidAmount,
    formatContractStatus: formatContractStatus,
    formatAmountBasis: formatAmountBasis,
    formatExceptionStatus: formatExceptionStatus,
    formatBidExceptionMetaText: formatBidExceptionMetaText,
    renderBudgetSourcesAndItemsHtml: renderBudgetSourcesAndItemsHtml,
    renderCouncilStatusBadge: renderCouncilStatusBadge,
    renderPolicyStatusBadge: renderPolicyStatusBadge,
    renderBudgetStatusBadge: renderBudgetStatusBadge,
    renderProposalStateBadge: renderProposalStateBadge,
    renderConfidenceBadge: renderConfidenceBadge,
    renderProposalSummary30Html: renderProposalSummary30Html,
    normalizeCheckQuestions: normalizeCheckQuestions,
    showToast: showToast,
    updateHeaderHeightVar: updateHeaderHeightVar,
    copyToClipboard: copyToClipboard,
    triggerDownload: triggerDownload,
    migrateCheckedArrayForProposal: migrateCheckedArrayForProposal,
    loadInitialLayers: loadInitialLayers,
    formatShortMonthDayTime: formatShortMonthDayTime,
    updateOfflineBanner: updateOfflineBanner,
    renderOfflineSaveUi: renderOfflineSaveUi,
    runWithConcurrency: runWithConcurrency,
    getBidVerificationMeta: getBidVerificationMeta,
    saveAllCitiesOffline: saveAllCitiesOffline,
    loadCollectionLedger: loadCollectionLedger,
    loadProductKeywords: loadProductKeywords,
    loadCityCouncilDetail: loadCityCouncilDetail,
    getMergedBidRecord: getMergedBidRecord,
    loadCityBidDetail: loadCityBidDetail,
    holidayShiftDaysForInterval: holidayShiftDaysForInterval,
    shiftDateIfInHolidayWindow: shiftDateIfInHolidayWindow,
    classifyActivityAlert: classifyActivityAlert,
    buildActivityRows: buildActivityRows,
    normalizeActivitySortMode: normalizeActivitySortMode,
    sortActivityRows: sortActivityRows,
    summarizeActivityRows: summarizeActivityRows
  });
})();
