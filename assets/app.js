(function () {
  "use strict";

  /* ==========================================================================
     1. Constants & Metadata
     ========================================================================== */
  const CITY_ORDER = [
    { cityId: "kasukabe", name: "春日部市" },
    { cityId: "ageo", name: "上尾市" },
    { cityId: "iruma", name: "入間市" },
    { cityId: "tokorozawa", name: "所沢市" },
    { cityId: "hanno", name: "飯能市" },
    { cityId: "sayama", name: "狭山市" },
    { cityId: "tsurugashima", name: "鶴ヶ島市" },
    { cityId: "hidaka", name: "日高市" },
    { cityId: "kawajima", name: "川島町" }
  ];

  const CITY_ID_SET = new Set(CITY_ORDER.map(function (c) { return c.cityId; }));

  const LAYER_SPECS = [
    { key: "manifest", label: "マニフェスト", path: "data/manifest.json", manifestKey: null },
    { key: "plans", label: "計画・施政方針", path: "data/plans.json", manifestKey: "plans" },
    { key: "budgets", label: "予算", path: "data/budgets.json", manifestKey: "budgets" },
    { key: "bids", label: "入札", path: "data/bids.json", manifestKey: "bids" },
    { key: "proposals", label: "営業仮説", path: "data/proposals.json", manifestKey: "proposals" },
    { key: "councilIndex", label: "議会一覧", path: "data/council/index.json", manifestKey: "council" }
  ];

  const STORAGE_KEYS = {
    notes: "msl_v254_user_notes",
    reports: "msl_v254_reports",
    settings: "msl_v254_settings"
  };

  const DECISION_OPTIONS = [
    { id: "attack", label: "攻める" },
    { id: "defend", label: "守る" },
    { id: "nurture", label: "育てる" },
    { id: "watch", label: "様子見" },
    { id: "pass", label: "見送り" }
  ];

  const COUNCIL_STATUS_ORDER = ["confirmed", "provisional", "unknown"];
  const COUNCIL_SORT_DEFAULT = "confirmed_first";

  const COUNCIL_STATUS_META = {
    confirmed: {
      short: "答弁確認済",
      label: "答弁確認済",
      desc: "答弁本文を確認済み",
      cls: "badge-confirmed"
    },
    provisional: {
      short: "質問まで確認",
      label: "質問まで確認",
      desc: "質問内容まで確認、答弁未確認",
      cls: "badge-provisional"
    },
    unknown: {
      short: "題名のみ確認",
      label: "題名のみ確認",
      desc: "質問タイトルまで",
      cls: "badge-unknown"
    }
  };

  const POLICY_STATUS_META = {
    CONFIRMED: { label: "施政方針: 確認済", cls: "badge-ok" },
    ACCEPTED_ALTERNATIVE: { label: "施政方針: 代替資料", cls: "badge-warn" },
    UNACQUIRED: { label: "施政方針: 未確認", cls: "badge-unknown" }
  };

  const BUDGET_STATUS_META = {
    VERIFIED: { label: "予算: 確認済", cls: "badge-ok" },
    NEEDS_REVALIDATION: { label: "予算: 要再確認", cls: "badge-warn" },
    UNVERIFIED_CANDIDATE: { label: "予算: 未特定", cls: "badge-warn" },
    UNKNOWN: { label: "予算: 未確認", cls: "badge-unknown" }
  };

  const PROPOSAL_STATE_META = {
    urgent: { label: "急ぎ", cls: "badge-urgent" },
    nurture: { label: "仕込み", cls: "badge-nurture" },
    ordered_follow: { label: "既発注・フォロー（新規提案除外）", cls: "badge-ordered" }
  };

  const CONFIDENCE_META = {
    "高": { label: "確度: 高", cls: "badge-conf-high" },
    "中": { label: "確度: 中", cls: "badge-conf-mid" },
    "低": { label: "確度: 低", cls: "badge-conf-low" }
  };

  const COUNCIL_PAGE_SIZE = 50;
  const PRODUCT_KEYWORDS_PATH = "config/product-keywords.json";
  const COLLECTION_LEDGER_PATH = "state/collection-ledger.json";
  const REVIEW_QUEUE_PATH = "state/proposal-review-queue.json";
  const PRODUCT_PRIORITY_META = {
    "重点": { label: "重点", cls: "badge-urgent" },
    "通常": { label: "通常", cls: "badge-info" },
    "対象外": { label: "対象外", cls: "badge-unknown" }
  };
  const PRODUCT_PRIORITY_RANK = { "重点": 0, "通常": 1, "対象外": 2 };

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
    loadErrors: {},
    cityNameMap: new Map(CITY_ORDER.map(function (c) { return [c.cityId, c.name]; })),
    councilDetails: {}, // cityId -> { status, data, map, error }
    productKeywords: { status: "idle", data: null, error: "", promise: null },
    productKeywordsQuery: "",
    productKeywordsPriority: "all",
    route: { view: "home", cityId: "", params: {} },
    councilFilter: { city: "", session: "", status: "", field: "", progress: "", q: "", sort: COUNCIL_SORT_DEFAULT },
    councilLimit: COUNCIL_PAGE_SIZE,
    councilFilterKey: "",
    proposalFilter: { city: "", state: "" },
    bidFilter: { city: "", category: "", q: "" },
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

  const SPECIFICITY_META = {
    direct: { code: "direct", label: "直リンク", cls: "badge-spec-direct" },
    list: { code: "list", label: "一覧", cls: "badge-spec-list" },
    portal: { code: "portal", label: "ポータルトップ", cls: "badge-spec-portal" },
    none: { code: "none", label: "URLなし", cls: "badge-spec-none" }
  };

  function classifyUrlSpecificity(url, layer) {
    const safe = safeHttpUrl(url);
    if (!safe) return "none";
    let parsed;
    try {
      parsed = new URL(safe);
    } catch (e) {
      return "none";
    }
    const path = (parsed.pathname || "/").toLowerCase();
    const host = (parsed.hostname || "").toLowerCase();
    const full = safe.toLowerCase();

    if (path === "" || path === "/" || path === "/index.html" || path === "/index.htm") {
      return "portal";
    }
    if (path.indexOf("densinyusatsu") !== -1 && (path.endsWith("/") || path.endsWith("/index.html"))) {
      return "portal";
    }
    if (full.indexOf("kf000showaction") !== -1 || path.endsWith("/1840.htm")) {
      return "portal";
    }
    if (full.indexOf("kk402showaction") !== -1 || full.indexOf("kb402showaction") !== -1) {
      return "direct";
    }
    if (full.indexOf("g07_shitsumon.asp") !== -1) {
      return "list";
    }
    if (/\/nyusatsukekkaichiran\/\d+\/\d+\.html$/i.test(path)) {
      return "direct";
    }
    if (
      path.indexOf("nyusatsukekkaichiran") !== -1 ||
      path.indexOf("nyusatsu_keiyaku") !== -1 ||
      path.indexOf("nyusatsu-keiyaku/kekka") !== -1 ||
      path.indexOf("itaku_nyuusatsu") !== -1
    ) {
      return "list";
    }
    if (layer === "budgets") {
      const budgetItems = (state.data && state.data.budgets && Array.isArray(state.data.budgets.items))
        ? state.data.budgets.items
        : [];
      for (let bi = 0; bi < budgetItems.length; bi += 1) {
        const bObj = budgetItems[bi];
        if (!bObj) continue;
        const srcs = Array.isArray(bObj.sources) ? bObj.sources : [];
        for (let si = 0; si < srcs.length; si += 1) {
          const s = srcs[si];
          if (s && s.url === safe && (s.specificity === "direct" || s.specificity === "list" || s.specificity === "portal")) {
            return s.specificity;
          }
        }
        if (bObj.officialUrl === safe) {
          return "list";
        }
      }
      return path.endsWith(".pdf") ? "direct" : "list";
    }
    if (layer === "council") {
      if (
        path.endsWith("/pg/index.html") ||
        path === "/hidakacity_parliament/index.html"
      ) {
        return "portal";
      }
      // Strict whitelist: only URLs that reach actual answer text / speech records.
      if (
        (host === "ssp.kaigiroku.net" || host.endsWith(".kaigiroku.net")) &&
        (path.indexOf("minuteview") !== -1 || path.indexOf("spminuteview") !== -1)
      ) {
        return "direct";
      }
      if (full.indexOf("voices2/minutes.html") !== -1 || path.indexOf("voiweb.exe") !== -1) {
        return "direct";
      }
      if (
        (host === "smart.discussvision.net" || host.endsWith(".discussvision.net")) &&
        path.indexOf("speech.html") !== -1
      ) {
        return "direct";
      }
      return "list";
    }
    return "direct";
  }

  function renderSpecificityBadge(url, layer) {
    const code = classifyUrlSpecificity(url, layer);
    const meta = SPECIFICITY_META[code] || SPECIFICITY_META.none;
    return '<span class="badge ' + escapeHtml(meta.cls) + '">' + escapeHtml(meta.label) + '</span>';
  }

  function renderExternalLink(url, label, cls, layer) {
    const safe = safeHttpUrl(url);
    if (!safe) {
      return '<span class="source-link-wrap"><span class="muted-text">出典URL未確認</span>' +
        '<span class="badge ' + SPECIFICITY_META.none.cls + '">' + SPECIFICITY_META.none.label + '</span></span>';
    }
    const clsAttr = cls ? ' class="' + escapeHtml(cls) + '"' : "";
    return '<span class="source-link-wrap">' +
      '<a href="' + escapeHtml(safe) + '" target="_blank" rel="noopener noreferrer"' + clsAttr + '>' + escapeHtml(label || safe) + '</a>' +
      renderSpecificityBadge(safe, layer) +
    '</span>';
  }

  function renderBidPortalCopyButton(b, customLabel) {
    if (!b || !b.controlNo) return "";
    const safe = safeHttpUrl(b.officialUrl);
    if (!safe || classifyUrlSpecificity(safe, "bids") !== "portal") return "";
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

  function buildEvidenceBacklinks() {
    const bidMap = new Map();
    const councilMap = new Map();
    const proposals = (state.data.proposals && state.data.proposals.items) || [];
    proposals.forEach(function (p) {
      const refs = p && p.evidenceRefs;
      if (!refs || typeof refs !== "object") return;
      (Array.isArray(refs.bids) ? refs.bids : []).forEach(function (cno) {
        if (!bidMap.has(cno)) bidMap.set(cno, []);
        bidMap.get(cno).push(p);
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

  function findBidByControlNo(controlNo) {
    const items = (state.data.bids && state.data.bids.items) || [];
    return items.find(function (b) { return b.controlNo === controlNo || b.recordKey === controlNo; }) || null;
  }

  function findCouncilIndexById(councilId) {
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

    // 2. budgets (only when proposal references budgets)
    const budgetRefs = Array.isArray(refs.budgets) ? refs.budgets : [];
    if (baseDate && budgetRefs.length > 0 && budgetsUpdated && budgetsUpdated > baseDate) {
      staleLayers.push("予算");
      staleDetails.push("予算 (" + budgetsUpdated + ")");
    }

    // 3. bids (per referenced bid openDate)
    const bidRefs = Array.isArray(refs.bids) ? refs.bids : [];
    bidRefs.forEach(function (cno) {
      const b = findBidByControlNo(cno);
      if (b && b.openDate && baseDate && b.openDate > baseDate) {
        newerBids.push({ controlNo: cno, openDate: b.openDate });
        staleDetails.push("入札 " + cno + " (" + b.openDate + ")");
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

  function getProposalBidDateSkew(p) {
    const f = getProposalFreshness(p);
    return {
      hasSkew: f.lastVerified ? f.isStale : (f.layerBidLag || f.isStale),
      layerLag: f.layerBidLag,
      propUpdated: f.propUpdated,
      bidsUpdated: f.bidsUpdated,
      newerBids: f.newerBids,
      freshness: f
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
    if (!status || status === "UNKNOWN") {
      return "契約状況未確認（落札確認のみ・契約締結/履行は未確認）";
    }
    if (status === "CONTRACT_AMOUNT_RECORDED") {
      return "調書に契約番号・契約金額記載あり（契約締結・履行状況は未確認）";
    }
    return String(status);
  }

  function formatAmountBasis(basis) {
    if (basis === "monthly") return "月額（総額ではない）";
    if (basis === "unit") return "単価契約（総額ではない）";
    if (basis === "unknown") return "総額未確認（賃貸借等）";
    if (basis === "total") return "総額ベース";
    return "金額形態未確認";
  }

  function formatExceptionStatus(status) {
    if (!status || status === "UNKNOWN") return "未確認";
    if (status === "DELETED") return "削除済";
    return String(status);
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
          return '<li>' + renderExternalLink(s.url, s.label || s.url, "", "budgets") + '</li>';
        }).join("") +
      '</ul></div>';
    }
    const rawItems = Array.isArray(budget.items) ? budget.items : [];
    const items = filterProposalId
      ? rawItems.filter(function (it) { return Array.isArray(it && it.proposalIds) && it.proposalIds.indexOf(filterProposalId) !== -1; })
      : rawItems;
    if (items.length > 0) {
      out += '<div class="mt-8"><p class="kv-label">' + (filterProposalId ? '関連する予算事業明細' : '主要事業明細') + '（' + escapeHtml(String(items.length)) + '件）</p><ul class="bullet-list">' +
        items.map(function (it) {
          const itemUrl = buildBudgetItemPdfUrl(it);
          const pageLabel = it.pdfPage ? (" (p." + escapeHtml(String(it.pdfPage)) + ")") : "";
          const linkHtml = itemUrl ? (" " + renderExternalLink(itemUrl, (it.sourceLabel || "原典PDF") + pageLabel, "", "budgets")) : "";
          return '<li><strong>' + escapeHtml(it.name || "事業名未記載") + '</strong>：' + escapeHtml(it.amount || "金額未確認") + linkHtml + '</li>';
        }).join("") +
      '</ul></div>';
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
  async function fetchJsonStrict(path) {
    const res = await fetch(path, { cache: "no-cache" });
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

  async function loadInitialLayers(onlyFailed) {
    const loadingEl = document.getElementById("loading-indicator");
    if (!state.initialLoaded && loadingEl) {
      loadingEl.classList.remove("hidden");
    }

    const targets = onlyFailed
      ? LAYER_SPECS.filter(function (spec) { return Boolean(state.loadErrors[spec.key]); })
      : LAYER_SPECS;

    const results = await Promise.allSettled(
      targets.map(function (spec) {
        return fetchJsonStrict(spec.path).then(function (json) {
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

    // Optional patrol state JSONs (graceful degradation: never surface as load errors)
    if (!onlyFailed) {
      await Promise.allSettled([
        fetchJsonStrict(COLLECTION_LEDGER_PATH).then(function (json) {
          if (json && typeof json === "object") state.data.ledger = json;
        }),
        fetchJsonStrict(REVIEW_QUEUE_PATH).then(function (json) {
          if (json && typeof json === "object") state.data.reviewQueue = json;
        })
      ]);
    }

    migrateAllNotesCheckedToStableIds();
    buildEvidenceBacklinks();
    populateStaticFilterOptions();
    renderHeaderMeta();
    renderLoadErrorBanner();
    syncRouteFromHash({ scrollMode: "keep" });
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

  function renderOfflineSaveUi() {
    const total = CITY_ORDER.length;
    const meta = getOfflineCacheMeta();
    const savedCount = meta.cities.length;
    const isAllSaved = savedCount >= total && total > 0;
    const timeText = formatShortMonthDayTime(meta.savedAt);
    const btnLabel = state.offlineSaveInProgress
      ? "オフライン保存中..."
      : "全" + total + "自治体をオフライン保存（約1.8MB）";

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
        maintStatus.textContent = "全" + total + "自治体の議会詳細を保存済みです（最終保存: " + (timeText || "記録済") + "）。圏外でも答弁者・出典URLを確認できます。";
      } else if (savedCount > 0) {
        maintStatus.textContent = savedCount + "/" + total + "自治体を保存済みです。下のボタンで全" + total + "自治体を端末キャッシュへ保存できます。";
      } else {
        maintStatus.textContent = "出発前に全" + total + "自治体の議会詳細（答弁者・確認事実・出典URL）を端末キャッシュへ保存できます。";
      }
    }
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

      const results = await Promise.all(
        CITY_ORDER.map(function (c) {
          return loadCityCouncilDetail(c.cityId, true).then(function (entry) {
            return { cityId: c.cityId, ok: entry && entry.status === "loaded" };
          });
        }).concat([
          loadProductKeywords(true).then(function () {
            return { cityId: null, ok: false };
          }),
          fetchJsonStrict(COLLECTION_LEDGER_PATH).then(function (json) {
            if (json && typeof json === "object") state.data.ledger = json;
            return { cityId: null, ok: false };
          }).catch(function () { return { cityId: null, ok: false }; }),
          fetchJsonStrict(REVIEW_QUEUE_PATH).then(function (json) {
            if (json && typeof json === "object") state.data.reviewQueue = json;
            return { cityId: null, ok: false };
          }).catch(function () { return { cityId: null, ok: false }; })
        ])
      );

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
        const map = new Map();
        (json.items || []).forEach(function (it) {
          if (it && it.id) map.set(it.id, it);
        });
        entry.status = "loaded";
        entry.data = json;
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
    ["council-city", "prop-city", "bid-city"].forEach(function (id) {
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
      if (k === "sort" && (!params[k] || params[k] === COUNCIL_SORT_DEFAULT)) return;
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
    const viewIds = ["home", "city", "council", "proposals", "bids", "maintenance"];
    viewIds.forEach(function (v) {
      const el = document.getElementById("view-" + v);
      if (el) el.classList.toggle("hidden", parsed.view !== v);
    });

    const activeTab = parsed.view === "city" ? "home" : parsed.view;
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
    const legendEl = document.getElementById("home-status-legend");
    const layersEl = document.getElementById("home-layers-strip");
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

    if (legendEl) legendEl.classList.add("hidden");
    if (layersEl) layersEl.classList.add("hidden");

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
    const bids = sortBidsByOpenDateDesc(
      ((state.data.bids && state.data.bids.items) || []).filter(function (b) { return b.cityId === cityId; })
    );
    const recentBids = bids.slice(0, 3);
    const moreBids = bids.slice(3);
    const bidExceptions = ((state.data.bids && state.data.bids.exceptions) || []).filter(function (ex) { return ex.cityId === cityId; });
    const councilAll = ((state.data.councilIndex && state.data.councilIndex.items) || []).filter(function (c) { return c.cityId === cityId; });
    const cStat = countCouncilStatuses(councilAll);
    const confirmedCouncil = sortCouncilByDateDesc(
      councilAll.filter(function (c) { return getEffectiveCouncilStatus(c) === "confirmed"; })
    );
    const recentConfirmed = confirmedCouncil.slice(0, 5);

    // Group sessions to separate answer-pending sessions (e.g., 12月会期) dynamically from data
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
          return '<li>[' + escapeHtml(ex.category || "区分不明") + '] ' + escapeHtml(ex.reason || "未確認") + '（' + escapeHtml(formatExceptionStatus(ex.status)) + '）</li>';
        }).join("") +
        '</ul></div>';
    }
    if (recentBids.length) {
      html += '<div class="card-stack" id="city-recent-bids-list">' + recentBids.map(renderBidCardHtml).join("") + '</div>';
      if (moreBids.length > 0) {
        html +=
          '<details class="disclosure mt-12" id="city-bids-more-accordion" data-bids-more="true">' +
            '<summary>全件を見る（残り' + escapeHtml(String(moreBids.length)) + '件／全' + escapeHtml(String(bids.length)) + '件）</summary>' +
            '<div class="disclosure-body">' +
              '<div class="card-stack">' + moreBids.map(renderBidCardHtml).join("") + '</div>' +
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
    const all = (state.data.councilIndex && state.data.councilIndex.items) || [];
    const f = state.councilFilter;
    const tokens = splitQueryTokens(f.q);

    return all.filter(function (it) {
      if (f.city && it.cityId !== f.city) return false;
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
        const hay = normalizeText(
          (it.theme || "") + " " + (it.questionSummary || "") + " " + (it.answerSummary || "")
        );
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

    const filtered = sortCouncilItems(filterCouncilItems(), state.councilFilter.sort);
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
      q: p.q || ""
    };
    const citySel = document.getElementById("bid-city");
    const catSel = document.getElementById("bid-category");
    const qEl = document.getElementById("bid-q");
    if (citySel) citySel.value = state.bidFilter.city;
    if (catSel) catSel.value = state.bidFilter.category;
    if (qEl && !state.ime.bid && qEl.value !== state.bidFilter.q) {
      qEl.value = state.bidFilter.q;
    }
  }

  function readBidControlsAndSyncUrl() {
    const citySel = document.getElementById("bid-city");
    const catSel = document.getElementById("bid-category");
    const qEl = document.getElementById("bid-q");
    state.bidFilter = {
      city: citySel ? citySel.value : "",
      category: catSel ? catSel.value : "",
      q: qEl ? qEl.value.trim() : ""
    };
    const hash = buildHash("bids", state.bidFilter);
    replaceCurrentHashState(hash);
    renderBids();
  }

  function renderBidCardHtml(b) {
    const participantsCount = Array.isArray(b.participants) ? b.participants.length : 0;
    const contractText = formatContractStatus(b.contractStatus);
    const contractCls = !b.contractStatus || b.contractStatus === "UNKNOWN" ? "badge-unknown" : "badge-ok";
    const amountBasisLabel = formatAmountBasis(b.amountBasis);
    const isNonTotalAmount = b.amountBasis && b.amountBasis !== "total";
    const linkedProps = (b.controlNo && state.backlinks.bidToProposals.get(b.controlNo)) || [];
    const isPortal = classifyUrlSpecificity(b.officialUrl, "bids") === "portal";
    const portalCopyBtn = isPortal ? renderBidPortalCopyButton(b, "管理番号コピー＋ポータルを開く") : "";
    const sourceFootHtml = isPortal && portalCopyBtn
      ? '<div class="source-link-wrap">' + portalCopyBtn + renderSpecificityBadge(b.officialUrl, "bids") + '</div>'
      : renderExternalLink(b.officialUrl, "出典リンク", "", "bids");

    return '<article class="item-card">' +
      '<div class="badge-row">' +
        '<span class="badge badge-info">' + escapeHtml(getCityName(b.cityId)) + '</span>' +
        '<span class="tag">' + escapeHtml(b.openDate || "開札日未確認") + '</span>' +
        '<span class="tag">' + escapeHtml(b.category || "区分未確認") + '</span>' +
        (b.controlNo ? '<span class="tag">管理番号: ' + escapeHtml(b.controlNo) + '</span>' : "") +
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
    const all = (state.data.bids && state.data.bids.items) || [];
    const exceptions = (state.data.bids && state.data.bids.exceptions) || [];
    const f = state.bidFilter;
    const tokens = splitQueryTokens(f.q);

    const filtered = sortBidsByOpenDateDesc(all.filter(function (b) {
      if (f.city && b.cityId !== f.city) return false;
      if (f.category && b.category !== f.category) return false;
      if (tokens.length > 0) {
        const hay = normalizeText(
          (b.title || "") + " " +
          (b.winner || "") + " " +
          (b.winnerCorpNo || "") + " " +
          (b.controlNo || "") + " " +
          (b.office || "") + " " +
          getCityName(b.cityId)
        );
        for (let i = 0; i < tokens.length; i++) {
          if (hay.indexOf(tokens[i]) === -1) return false;
        }
      }
      return true;
    }));

    if (exBox) {
      const relevantEx = f.city
        ? exceptions.filter(function (ex) { return ex.cityId === f.city; })
        : exceptions;
      if (relevantEx.length > 0) {
        exBox.innerHTML =
          '<details class="disclosure">' +
            '<summary>取得例外・未確認区分を見る（' + escapeHtml(String(relevantEx.length)) + '件）</summary>' +
            '<ul class="bullet-list">' +
            relevantEx.map(function (ex) {
              return '<li><strong>' + escapeHtml(getCityName(ex.cityId)) + '</strong> [' + escapeHtml(ex.category || "") + ']: ' + escapeHtml(ex.reason || "") + '（' + escapeHtml(formatExceptionStatus(ex.status)) + '）</li>';
            }).join("") +
            '</ul>' +
          '</details>';
      } else {
        exBox.innerHTML = "";
      }
    }

    if (metaEl) {
      metaEl.textContent = "全" + all.length + "件中 " + filtered.length + "件表示";
    }

    if (listEl) {
      if (filtered.length === 0) {
        listEl.innerHTML =
          '<div class="empty-state">' +
            '<p><strong>条件に合う記録が見つかりません。発注が無いことの証明ではありません。</strong></p>' +
            '<p>取得対象外・未公表区分や表記ゆれにより表示されない場合があります。</p>' +
          '</div>';
      } else {
        listEl.innerHTML = filtered.map(renderBidCardHtml).join("");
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

    const patrolSummary = document.getElementById("maint-patrol-summary");
    if (patrolSummary) {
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

    // Source URL specificity summary across all layers
    renderMaintenanceSpecificity();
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
        stat: tallySpecificity(bids, function (x) { return classifyUrlSpecificity(x.officialUrl, "bids"); }, "bids"),
        note: "ポータルトップは管理番号コピー起動対応"
      },
      {
        label: "営業仮説（代表URL）",
        stat: tallySpecificity(proposals, function (x) { return classifyUrlSpecificity(x.officialUrl, "proposals"); }, "proposals"),
        note: "計画PDF頁特定 " + pinnedPlanSources + "/" + totalPlanSources + "件（施政方針" + mayorPolicyLinkOnlyCount + "件はリンクのみ）"
      },
      {
        label: "議会詳細（取得済 " + loadedCities.length + "/" + CITY_ORDER.length + "自治体）",
        stat: tallySpecificity(loadedCouncilItems, function (x) { return classifyUrlSpecificity(x.officialUrl, "council"); }, "council"),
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
      ["comprehensivePlan", "dxPlan", "mayorPolicy", "masterPlanPeriods"].forEach(function (k) {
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
    const bidMap = new Map(((state.data.bids && state.data.bids.items) || []).map(function (b) { return [b.controlNo, b]; }));
    const councilIdSet = new Set(councilItems.map(function (c) { return c.id; }));
    const planMap = new Map(((state.data.plans && state.data.plans.items) || []).map(function (p) { return [p.cityId, p]; }));
    const budgetIdSet = new Set(((state.data.budgets && state.data.budgets.items) || []).map(function (b) { return b.cityId; }));

    proposalItems.forEach(function (p) {
      const refs = p && p.evidenceRefs;
      if (!refs || typeof refs !== "object") {
        missingEvidence.push(p.id + ":evidenceRefs欠落");
        return;
      }
      (refs.bids || []).forEach(function (cno) {
        const b = bidMap.get(cno);
        if (!b) missingEvidence.push(p.id + ":bid=" + cno);
        else if (b.deletionRecommended || b.dataQualityFlag || b.verificationStatus === "NOT_FOUND_DELETE_RECOMMENDED" || b.verificationStatus === "SIMILAR_ONLY_HOLD") {
          flaggedEvidence.push(p.id + ":bid=" + cno);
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
        if (!budgetIdSet.has(bref)) missingEvidence.push(p.id + ":budget=" + bref);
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
     13b. Copilot Brief Markdown Export (Public Data Only)
     ========================================================================== */
  let copilotExportInProgress = false;

  const MD_PLAN_KEY_LABELS = {
    comprehensivePlan: "総合計画",
    dxPlan: "DX推進計画",
    mayorPolicy: "施政方針",
    masterPlanPeriods: "都市計画マスタープラン期間"
  };

  const MD_COUNCIL_STATUS_LABELS = {
    confirmed: "答弁確認済",
    provisional: "質問まで確認（答弁未確認）",
    unknown: "題名のみ確認（答弁未確認）",
    withdrawn: "答弁なし（取り下げ等）"
  };

  function mdSingleLine(val, fallback) {
    const fb = fallback !== undefined ? fallback : "未記載";
    if (val === null || val === undefined) return fb;
    const text = String(val).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    return text || fb;
  }

  function mdEncodeUrl(url) {
    const safe = safeHttpUrl(url);
    if (!safe) return "";
    return safe
      .replace(/ /g, "%20")
      .replace(/\t/g, "%09")
      .replace(/[\r\n]/g, "")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29");
  }

  function mdLink(url, label) {
    const encoded = mdEncodeUrl(url);
    if (!encoded) return "出典URL未確認";
    const text = mdSingleLine(label || url, url).replace(/\[/g, "［").replace(/\]/g, "］");
    return "[" + text + "](" + encoded + ")";
  }

  function mdSpecLabel(url, layer) {
    const code = classifyUrlSpecificity(url, layer);
    return (SPECIFICITY_META[code] && SPECIFICITY_META[code].label) || "URLなし";
  }

  function mdIsFlaggedBid(b) {
    if (!b || typeof b !== "object") return true;
    if (b.deletionRecommended === true) return true;
    if (b.verificationStatus === "NOT_FOUND_DELETE_RECOMMENDED" || b.verificationStatus === "SIMILAR_ONLY_HOLD") return true;
    if (b.dataQualityFlag) return true;
    return false;
  }

  function mdFormatLocalTimestamp(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    const offsetMin = -d.getTimezoneOffset();
    const sign = offsetMin >= 0 ? "+" : "-";
    const absOff = Math.abs(offsetMin);
    const offH = String(Math.floor(absOff / 60)).padStart(2, "0");
    const offM = String(absOff % 60).padStart(2, "0");
    return yyyy + "-" + mm + "-" + dd + " " + hh + ":" + mi + ":" + ss + " " + sign + offH + ":" + offM;
  }

  function mdFormatFileDate(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  function mdCouncilCounts(items) {
    const out = { total: items.length, confirmed: 0, provisional: 0, unknown: 0, withdrawn: 0 };
    items.forEach(function (it) {
      const eff = getEffectiveCouncilStatus(it);
      if (Object.prototype.hasOwnProperty.call(out, eff)) out[eff] += 1;
      else out.unknown += 1;
    });
    return out;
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
    await Promise.allSettled(missing.map(function (cid) { return loadCityCouncilDetail(cid, false); }));
    const loadedCount = targets.filter(function (cid) {
      return state.councilDetails[cid] && state.councilDetails[cid].status === "loaded";
    }).length;
    return { loaded: loadedCount, total: targets.length };
  }

  function renderMdPlanBudgetBlock(cityId, cityName, planObj, budgetObj) {
    const lines = ["### 自治体基礎情報・計画・予算【事実】", ""];
    if (planObj) {
      if (safeHttpUrl(planObj.officialUrl)) {
        lines.push("- 自治体公式: " + mdLink(planObj.officialUrl, cityName + "公式サイト"));
      }
      const cp = planObj.comprehensivePlan;
      if (cp && typeof cp === "object") {
        const links = [];
        if (safeHttpUrl(cp.url)) links.push(mdLink(cp.url, "公式ページ") + "（" + mdSpecLabel(cp.url, "plans") + "）");
        if (safeHttpUrl(cp.pdfUrl) && cp.pdfUrl !== cp.url) links.push(mdLink(cp.pdfUrl, "公式PDF") + "（" + mdSpecLabel(cp.pdfUrl, "plans") + "）");
        lines.push("- 総合計画: " + mdSingleLine(cp.title) + (links.length ? " — " + links.join(" / ") : ""));
      }
      const dx = planObj.dxPlan;
      if (dx && typeof dx === "object") {
        const links = [];
        if (safeHttpUrl(dx.url)) links.push(mdLink(dx.url, "公式ページ") + "（" + mdSpecLabel(dx.url, "plans") + "）");
        if (safeHttpUrl(dx.pdfUrl) && dx.pdfUrl !== dx.url) links.push(mdLink(dx.pdfUrl, "公式PDF") + "（" + mdSpecLabel(dx.pdfUrl, "plans") + "）");
        lines.push("- DX推進計画: " + mdSingleLine(dx.title) + (links.length ? " — " + links.join(" / ") : ""));
      }
      const mpp = planObj.masterPlanPeriods;
      if (mpp && typeof mpp === "object") {
        const links = [];
        if (safeHttpUrl(mpp.url)) links.push(mdLink(mpp.url, "公式ページ"));
        if (safeHttpUrl(mpp.pdfUrl) && mpp.pdfUrl !== mpp.url) links.push(mdLink(mpp.pdfUrl, "公式PDF"));
        lines.push(
          "- 都市計画マスタープラン期間: 目標年次 " + mdSingleLine(mpp.targetYear, "未確認") +
          " / 改定作業 " + mdSingleLine(mpp.revisionWorkPeriod, "未確認") +
          (links.length ? " — " + links.join(" / ") : "")
        );
      }
      const mp = planObj.mayorPolicy;
      if (mp && typeof mp === "object") {
        const stLabel = (POLICY_STATUS_META[mp.status] && POLICY_STATUS_META[mp.status].label) || ("施政方針: " + (mp.status || "未確認"));
        const links = [];
        if (safeHttpUrl(mp.url)) links.push(mdLink(mp.url, "公式ページ（リンクのみ）") + "（" + mdSpecLabel(mp.url, "plans") + "）");
        if (safeHttpUrl(mp.pdfUrl) && mp.pdfUrl !== mp.url) links.push(mdLink(mp.pdfUrl, "公式PDF（リンクのみ）") + "（" + mdSpecLabel(mp.pdfUrl, "plans") + "）");
        lines.push(
          "- " + stLabel + "（" + mdSingleLine(mp.mayorName, "未記載") + " / " +
          mdSingleLine(mp.officialTitle, "施政方針") + " / " + mdSingleLine(mp.publishedDate, "公表日未確認") + "）" +
          (links.length ? " — " + links.join(" / ") : "")
        );
      }
    } else {
      lines.push("- 計画情報: 未収録");
    }

    if (budgetObj) {
      const bst = (BUDGET_STATUS_META[budgetObj.status] && BUDGET_STATUS_META[budgetObj.status].label) || ("予算: " + (budgetObj.status || "未確認"));
      const bLink = safeHttpUrl(budgetObj.officialUrl)
        ? " — " + mdLink(budgetObj.officialUrl, "公式予算ページ") + "（" + mdSpecLabel(budgetObj.officialUrl, "budgets") + "）"
        : "";
      lines.push(
        "- " + bst + "（" + mdSingleLine(budgetObj.budgetType, "区分未確認") + "）: " +
        mdSingleLine(budgetObj.title, "予算概要未記載") + " / 金額記載: " +
        mdSingleLine(budgetObj.amount, "未確認") + bLink
      );
      const directPdfs = (Array.isArray(budgetObj.sources) ? budgetObj.sources : []).filter(function (s) {
        return s && safeHttpUrl(s.url) && s.url !== budgetObj.officialUrl && s.specificity === "direct";
      });
      if (directPdfs.length > 0) {
        lines.push("  - 関連公式PDF（直リンク）: " + directPdfs.map(function (s) {
          return mdLink(s.url, s.title || s.label || s.url);
        }).join(" / "));
      }
    } else {
      lines.push("- 予算情報: 未収録");
    }

    lines.push("");
    return lines;
  }

  function renderMdProposalBlock(prop, planObj, budgetObj, bidByCno, councilIdxById) {
    const ordered = isOrderedProposal(prop);
    const stateBadge = ordered
      ? "既発注・フォロー（新規提案候補から除外）"
      : (prop.aiState === "urgent" ? "急ぎ" : (prop.aiState === "nurture" ? "仕込み" : (prop.aiState || "区分未確認")));
    const pid = prop.id || "";
    const lines = [
      "##### [" + stateBadge + "] " + mdSingleLine(prop.title, "無題") + " (`" + pid + "`)",
      ""
    ];
    if (ordered) {
      lines.push("- **区分**: **既発注・フォロー（新規提案候補から除外 / isAlreadyOrdered: true）**");
    } else {
      lines.push("- **区分**: 新規提案候補（" + stateBadge + " / isAlreadyOrdered: false）");
    }
    lines.push("- **最終確認日**: " + mdSingleLine(prop.lastVerifiedAt, "未確認"));
    lines.push("- **対象部署**: " + mdSingleLine(prop.targetDept, "未記載"));
    const services = Array.isArray(prop.services) ? prop.services.filter(Boolean) : [];
    lines.push("- **関連領域**: " + (services.length ? services.join(" / ") : "未記載"));
    lines.push("");

    const pb = prop.policyBasis || {};
    const wn = prop.whyNow || {};
    const conf = prop.confidence || {};
    lines.push("###### 【推測・仮説（公開情報からの整理）】");
    lines.push("");
    lines.push("- **30秒サマリ**: " + mdSingleLine(prop.summary30));
    lines.push("- **確度**: " + mdSingleLine(conf.level, "未確認") + "（理由: " + mdSingleLine(conf.reason, "未記載") + "）");
    lines.push("- **なぜ今か（計画・DX）**: " + mdSingleLine(wn.planDx));
    lines.push("- **なぜ今か（予算・入札）**: " + mdSingleLine(wn.budgetBid));
    lines.push("- **政策方針との接続**: " + mdSingleLine(pb.connectionNote));

    const questions = normalizeCheckQuestions(prop).map(function (q) { return q.text; });
    lines.push("- **確認質問（ヒアリング項目）**:");
    if (questions.length) {
      questions.forEach(function (q, idx) {
        lines.push("  " + (idx + 1) + ". " + mdSingleLine(q));
      });
    } else {
      lines.push("  - 記載なし");
    }

    const unknowns = (Array.isArray(prop.unknowns) ? prop.unknowns : []).filter(function (u) {
      return typeof u === "string" && u.trim();
    });
    lines.push("- **未確認事項**:");
    if (unknowns.length) {
      unknowns.forEach(function (u) {
        lines.push("  - " + mdSingleLine(u));
      });
    } else {
      lines.push("  - 記載なし");
    }
    lines.push("");

    const refs = prop.evidenceRefs || {};
    const planRefs = Array.isArray(refs.plans) ? refs.plans : [];
    const budgetRefs = Array.isArray(refs.budgets) ? refs.budgets : [];
    const bidRefs = Array.isArray(refs.bids) ? refs.bids : [];
    const councilRefs = Array.isArray(refs.councils) ? refs.councils : [];

    lines.push("###### 【事実（根拠原典リンク・公開記録）】");
    lines.push("");
    if (safeHttpUrl(prop.officialUrl)) {
      lines.push("- **代表公式出典**: " + mdLink(prop.officialUrl, "公式出典") + "（" + mdSpecLabel(prop.officialUrl, "proposals") + "）");
    }

    // Plans
    lines.push("- **計画・施政方針原典（" + planRefs.length + "件）**:");
    if (!planRefs.length) {
      lines.push("  - 紐付けなし");
    } else {
      planRefs.forEach(function (pref) {
        const refStr = String(pref || "");
        const colonIdx = refStr.indexOf(":");
        if (colonIdx === -1) {
          lines.push("  - 参照先未確認: " + refStr);
          return;
        }
        const pkey = refStr.slice(colonIdx + 1);
        const sec = planObj && typeof planObj[pkey] === "object" ? planObj[pkey] : null;
        if (!sec) {
          lines.push("  - 参照先未確認: " + refStr);
          return;
        }
        const src = findPlanSourceForRef(prop, refStr);
        const isMayor = pkey === "mayorPolicy";
        const kLabel = MD_PLAN_KEY_LABELS[pkey] || pkey;
        const pageUrl = safeHttpUrl(sec.url);
        const rawPdfUrl = safeHttpUrl((src && src.pdfUrl) || sec.pdfUrl);
        const hasPinned = !isMayor && Boolean(src && typeof src.pdfPage === "number" && Number.isInteger(src.pdfPage) && src.pdfPage >= 1);

        const linkParts = [];
        if (hasPinned && rawPdfUrl) {
          const pinnedUrl = buildPdfPageUrl(rawPdfUrl, src.pdfPage);
          const pgText = formatPdfPageBadgeText(src);
          linkParts.push(mdLink(pinnedUrl, pgText) + "（" + mdSpecLabel(pinnedUrl, "plans") + "）");
        } else if (rawPdfUrl && rawPdfUrl !== pageUrl) {
          const pdfLbl = isMayor ? "公式PDF（リンクのみ）" : "公式PDF（ページ未特定）";
          linkParts.push(mdLink(rawPdfUrl, pdfLbl) + "（" + mdSpecLabel(rawPdfUrl, "plans") + "）");
        }
        if (pageUrl) {
          const pageLbl = isMayor ? (sec.officialTitle || "施政方針ページ") : (kLabel + "公式ページ");
          linkParts.push(mdLink(pageUrl, pageLbl) + "（" + mdSpecLabel(pageUrl, "plans") + "）");
        }

        const titleTxt = isMayor
          ? sec.officialTitle
          : (pkey === "masterPlanPeriods"
            ? ("目標年次 " + mdSingleLine(sec.targetYear, "未確認") + " / 改定作業 " + mdSingleLine(sec.revisionWorkPeriod, "未確認"))
            : sec.title);
        lines.push(
          "  - **" + kLabel + "**: " + mdSingleLine(titleTxt, kLabel) +
          (linkParts.length ? " — " + linkParts.join(" / ") : " — 公式URL未登録")
        );
        if (src && (src.quote || src.note)) {
          const extras = [];
          if (src.quote) extras.push("引用「" + mdSingleLine(src.quote) + "」");
          if (src.note) extras.push(mdSingleLine(src.note));
          lines.push("    - " + extras.join(" / "));
        }
      });
    }

    // Budgets
    lines.push("- **予算原典（" + budgetRefs.length + "件）**:");
    if (!budgetRefs.length) {
      lines.push("  - 紐付けなし（該当予算未確認または別事業）");
    } else {
      budgetRefs.forEach(function (bref) {
        if (!budgetObj || budgetObj.cityId !== bref) {
          lines.push("  - 参照先未確認: " + bref);
          return;
        }
        const bst = (BUDGET_STATUS_META[budgetObj.status] && BUDGET_STATUS_META[budgetObj.status].label) || String(budgetObj.status || "未確認");
        const bLink = safeHttpUrl(budgetObj.officialUrl)
          ? " — " + mdLink(budgetObj.officialUrl, "公式予算資料") + "（" + mdSpecLabel(budgetObj.officialUrl, "budgets") + "）"
          : "";
        lines.push(
          "  - " + bst + "｜" + mdSingleLine(budgetObj.title) +
          "（金額記載: " + mdSingleLine(budgetObj.amount, "未確認") + "）" + bLink
        );
        const linkedItems = (Array.isArray(budgetObj.items) ? budgetObj.items : []).filter(function (it) {
          return it && Array.isArray(it.proposalIds) && it.proposalIds.indexOf(pid) !== -1;
        });
        linkedItems.forEach(function (it) {
          const srcUrl = safeHttpUrl(it.sourceUrl);
          const pg = it.pdfPage;
          let itemLink = "出典URL未確認";
          if (srcUrl && typeof pg === "number" && Number.isInteger(pg) && pg >= 1) {
            itemLink = mdLink(buildPdfPageUrl(srcUrl, pg), "原典PDF p." + pg);
          } else if (srcUrl) {
            itemLink = mdLink(srcUrl, "原典資料");
          }
          lines.push(
            "    - 事業明細: " + mdSingleLine(it.name) + "｜" + mdSingleLine(it.amount, "金額未確認") + " — " + itemLink
          );
        });
      });
    }

    // Bids
    lines.push("- **入札原典（" + bidRefs.length + "件）**:");
    if (!bidRefs.length) {
      lines.push("  - 紐付けなし");
    } else {
      bidRefs.forEach(function (cno) {
        const bid = bidByCno.get(cno);
        if (!bid) {
          lines.push("  - 参照先未確認: 管理番号 `" + cno + "`");
          return;
        }
        const spec = classifyUrlSpecificity(bid.officialUrl, "bids");
        const specLbl = (SPECIFICITY_META[spec] && SPECIFICITY_META[spec].label) || "URLなし";
        const portalNote = spec === "portal" ? (" ※ポータルトップのため管理番号 `" + bid.controlNo + "` で検索") : "";
        lines.push(
          "  - 管理番号 `" + bid.controlNo + "`｜開札日: " + mdSingleLine(bid.openDate, "未確認") +
          "｜区分: " + mdSingleLine(bid.category, "未確認") +
          "｜案件名: " + mdSingleLine(bid.title) +
          "｜落札者: " + mdSingleLine(bid.winner, "未確認") +
          "｜金額: " + formatBidAmount(bid.amount) + "（" + formatAmountBasis(bid.amountBasis) + "／" + mdSingleLine(bid.priceBasis, "税・価格区分未確認") + "）" +
          "｜契約: " + formatContractStatus(bid.contractStatus) +
          " — " + mdLink(bid.officialUrl, "入札出典") + "（" + specLbl + "）" + portalNote
        );
      });
    }

    // Councils
    lines.push("- **議会答弁原典（" + councilRefs.length + "件）**:");
    if (!councilRefs.length) {
      lines.push("  - 紐付けなし");
    } else {
      councilRefs.forEach(function (cid) {
        const base = councilIdxById.get(cid) || null;
        const detail = getLoadedCouncilDetailById(cid, (base && base.cityId) || prop.cityId);
        const rec = detail || base;
        if (!rec) {
          lines.push("  - 参照先未確認: 議会ID `" + cid + "`");
          return;
        }
        const eff = getEffectiveCouncilStatus(rec);
        const stLbl = MD_COUNCIL_STATUS_LABELS[eff] || eff;
        const answerer = mdSingleLine(detail && detail.answererRole, "未確認");
        const prog = formatProgressDisplay(rec.progressBucket, rec.progress);
        const srcUrl = detail && detail.officialUrl;
        let srcTitle = detail && detail.sourceTitle;
        if (!srcTitle && detail && Array.isArray(detail.sources) && detail.sources.length > 0) {
          srcTitle = detail.sources[0].label;
        }
        const srcPart = srcUrl
          ? (mdLink(srcUrl, srcTitle || "議会出典") + "（" + mdSpecLabel(srcUrl, "council") + "）")
          : "出典URL未確認（詳細JSON未読込）";
        lines.push(
          "  - [" + stLbl + "] " + mdSingleLine(rec.meetingDate, "会議日未確認") + " / " +
          formatSessionKey(rec.sessionKey) + "｜テーマ: " + mdSingleLine(rec.theme) +
          "｜答弁者: " + answerer + "｜進捗: " + prog + " — " + srcPart
        );
        lines.push("    - 質問要約: " + mdSingleLine(rec.questionSummary));
        lines.push("    - 答弁要約: " + mdSingleLine(rec.answerSummary));
      });
    }

    lines.push("");
    return lines;
  }

  function renderMdCityCouncilSummary(cityId, cityCouncilItems) {
    const counts = mdCouncilCounts(cityCouncilItems);
    const lines = [
      "### 直近の議会動向サマリ【事実】",
      "",
      "- **収録件数**: 計" + counts.total + "件（答弁確認済 " + counts.confirmed + "件 / 質問まで確認 " + counts.provisional + "件 / 題名のみ確認 " + counts.unknown + "件 / 答弁なし・取り下げ等 " + counts.withdrawn + "件）"
    ];

    const bySession = {};
    cityCouncilItems.forEach(function (it) {
      const sk = it.sessionKey || "不明";
      if (!bySession[sk]) {
        bySession[sk] = { total: 0, confirmed: 0, provisional: 0, unknown: 0, withdrawn: 0 };
      }
      bySession[sk].total += 1;
      const eff = getEffectiveCouncilStatus(it);
      bySession[sk][Object.prototype.hasOwnProperty.call(bySession[sk], eff) ? eff : "unknown"] += 1;
    });
    const skKeys = Object.keys(bySession).sort().reverse();
    if (skKeys.length > 0) {
      lines.push("- **会期別内訳**: " + skKeys.map(function (sk) {
        const b = bySession[sk];
        return formatSessionKey(sk) + " " + b.total + "件（確認済" + b.confirmed + "・未確認" + (b.provisional + b.unknown) + "・取下等" + b.withdrawn + "）";
      }).join(" / "));
    }
    lines.push("- ※ 12月会期は会議録未公表等により答弁未確認を含みます。「検討」は実施決定を意味しません。");
    lines.push("");

    const confirmed = sortCouncilByDateDesc(cityCouncilItems.filter(function (it) {
      return getEffectiveCouncilStatus(it) === "confirmed";
    }));
    const top5 = confirmed.slice(0, 5);
    if (!top5.length) {
      lines.push("答弁確認済みの議会記録はまだありません。");
    } else {
      lines.push("**直近の答弁確認済み記録（最新" + top5.length + "件）**:");
      lines.push("");
      top5.forEach(function (it) {
        const detail = getLoadedCouncilDetailById(it.id, cityId);
        const srcUrl = detail && detail.officialUrl;
        let srcTitle = detail && detail.sourceTitle;
        if (!srcTitle && detail && Array.isArray(detail.sources) && detail.sources.length > 0) {
          srcTitle = detail.sources[0].label;
        }
        const srcPart = srcUrl
          ? (mdLink(srcUrl, srcTitle || "議会出典") + "（" + mdSpecLabel(srcUrl, "council") + "）")
          : "出典URL未確認（詳細JSON未読込）";
        const prog = formatProgressDisplay(it.progressBucket, it.progress);
        lines.push(
          "- " + mdSingleLine(it.meetingDate, "会議日未確認") + " / " + formatSessionKey(it.sessionKey) +
          "｜" + mdSingleLine(it.theme) + "｜進捗: " + prog + " — " + srcPart
        );
        lines.push("  - 答弁要約: " + mdSingleLine(it.answerSummary));
      });
    }
    lines.push("");
    return lines;
  }

  function renderMdCityBidSummary(cityBids, cityExceptions) {
    const validBids = sortBidsByOpenDateDesc(cityBids.filter(function (b) { return !mdIsFlaggedBid(b); }));
    const lines = [
      "### 直近の入札動向サマリ【事実】",
      "",
      "- **収録件数**: " + validBids.length + "件（金額は原典記載値のまま・税区分/単位の合算換算なし・0件でも発注なしの証明ではありません）",
      ""
    ];
    const top5 = validBids.slice(0, 5);
    if (!top5.length) {
      lines.push("公開入札記録はありません（未公表・取得対象外の可能性があります）。");
    } else {
      lines.push("**直近の公開入札結果（開札日降順・最新" + top5.length + "件）**:");
      lines.push("");
      top5.forEach(function (b) {
        const spec = classifyUrlSpecificity(b.officialUrl, "bids");
        const specLbl = (SPECIFICITY_META[spec] && SPECIFICITY_META[spec].label) || "URLなし";
        const portalNote = spec === "portal" ? (" ※管理番号 `" + b.controlNo + "` で検索") : "";
        lines.push(
          "- " + mdSingleLine(b.openDate, "開札日未確認") + "｜管理番号 `" + b.controlNo + "`" +
          "｜" + mdSingleLine(b.category, "区分未確認") + "｜" + mdSingleLine(b.title) +
          "｜落札者: " + mdSingleLine(b.winner, "未確認") +
          "｜金額: " + formatBidAmount(b.amount) + "（" + formatAmountBasis(b.amountBasis) + "／" + mdSingleLine(b.priceBasis, "区分未確認") + "）" +
          "｜" + formatContractStatus(b.contractStatus) +
          " — " + mdLink(b.officialUrl, "入札出典") + "（" + specLbl + "）" + portalNote
        );
      });
    }
    if (cityExceptions.length > 0) {
      lines.push("");
      lines.push("**取得例外・未確認区分（" + cityExceptions.length + "件）**:");
      lines.push("");
      cityExceptions.forEach(function (ex) {
        lines.push(
          "- [" + mdSingleLine(ex.category, "区分不明") + "] " + mdSingleLine(ex.reason) +
          "（状態: " + formatExceptionStatus(ex.status) + "）"
        );
      });
    }
    lines.push("");
    return lines;
  }

  function buildCopilotBriefMarkdown(targetCityId, generatedAtStr) {
    const selectedCity = targetCityId && CITY_ID_SET.has(targetCityId) ? targetCityId : "";
    const targetCities = selectedCity
      ? [{ cityId: selectedCity, name: getCityName(selectedCity) }]
      : CITY_ORDER.slice();
    const targetIdSet = new Set(targetCities.map(function (c) { return c.cityId; }));

    const manifest = state.data.manifest || {};
    const mLayers = manifest.layers || {};
    const plansItems = (state.data.plans && state.data.plans.items) || [];
    const budgetsItems = (state.data.budgets && state.data.budgets.items) || [];
    const bidsAll = (state.data.bids && state.data.bids.items) || [];
    const bidsExceptions = (state.data.bids && state.data.bids.exceptions) || [];
    const proposalsAll = (state.data.proposals && state.data.proposals.items) || [];
    const councilAll = (state.data.councilIndex && state.data.councilIndex.items) || [];

    const planByCity = new Map(plansItems.map(function (p) { return [p.cityId, p]; }));
    const budgetByCity = new Map(budgetsItems.map(function (b) { return [b.cityId, b]; }));
    const bidByCno = new Map();
    bidsAll.forEach(function (b) {
      if (b && b.controlNo) bidByCno.set(b.controlNo, b);
    });
    const councilIdxById = new Map(councilAll.map(function (c) { return [c.id, c]; }));

    const targetProposals = proposalsAll.filter(function (p) { return targetIdSet.has(p.cityId); });
    const targetBids = bidsAll.filter(function (b) { return targetIdSet.has(b.cityId) && !mdIsFlaggedBid(b); });
    const targetCouncils = councilAll.filter(function (c) { return targetIdSet.has(c.cityId); });
    const cStats = mdCouncilCounts(targetCouncils);

    const newProps = targetProposals.filter(function (p) { return !isOrderedProposal(p); });
    const urgentCount = newProps.filter(function (p) { return p.aiState === "urgent"; }).length;
    const nurtureCount = newProps.length - urgentCount;
    const orderedCount = targetProposals.length - newProps.length;

    const genTs = generatedAtStr || mdFormatLocalTimestamp(new Date());
    const baseDate = manifest.generatedAt || "未確認";
    const layerDates = [
      ["plans", "計画"],
      ["budgets", "予算"],
      ["bids", "入札"],
      ["proposals", "営業仮説"],
      ["council", "議会"]
    ].map(function (pair) {
      const info = mLayers[pair[0]] || {};
      return pair[1] + ": " + (info.updatedAt || "未確認");
    }).join(" / ");

    const scopeText = selectedCity
      ? (getCityName(selectedCity) + "（" + selectedCity + "・" + targetProposals.length + "仮説）")
      : ("全自治体（" + targetCities.length + "自治体・全" + targetProposals.length + "仮説）");

    let lines = [
      "# 自治体営業参謀 公開情報ブリーフ（社内Copilot掛け合わせ用）",
      "",
      "- **生成日時**: " + genTs,
      "- **データ基準日**: " + baseDate + "（" + layerDates + "）",
      "- **出力範囲**: " + scopeText,
      "- **情報区分**: **公開情報のみ**（自治体公式サイト・公開議会会議録・公開入札結果・公開予算書/計画書のみを収録。社内機密・個人情報・端末内訪問メモは含みません）",
      "",
      "## 使い方（社内Copilotとの掛け合わせ手順）",
      "",
      "1. このMarkdownファイルを社内の商材情報（サービス一覧・強み・導入事例・対象規模など）と一緒に社内Copilotへ読み込ませてください。",
      "2. 公開情報側の「推測・仮説」と「事実（根拠原典リンク・公開記録）」はセクション単位で分離表記しています。社内商材との適合性評価や提案書ドラフト作成時は、必ず原典リンクを照合してください。",
      "3. **既発注・フォロー**区分の仮説は既に落札・発注済みの案件を含みます。新規提案候補へ混入させず、保守・次工程連携フォローとして扱ってください。",
      "4. 議会記録の「検討」は実施決定を意味しません。入札検索0件は発注なしの証明ではなく、入札金額は原典記載値のまま（税区分・単位の合算・換算不可）です。",
      "5. 本資料は**公開情報のみ**で構成されています。社内機密・個人情報を追記したコピーを公開場所（GitHub等）へアップロードしないでください。",
      "",
      "### 社内Copilot投入プロンプト例",
      "",
      "```text",
      "添付した「公開情報ブリーフ（公開情報のみ）」と「自社商材情報」を掛け合わせて、",
      "新規提案候補（急ぎ・仕込み）ごとに以下を整理してください。",
      "※「既発注・フォロー」は新規提案から除外し、保守・次工程フォローとして別表にしてください。",
      "※「事実」と「推測・仮説」を混同せず、必ず原典リンクと未確認事項を残してください。",
      "1. 最も適合する自社商材と提案切り口（根拠となる計画・予算・議会・入札を引用）",
      "2. 初回ヒアリングで確認すべき質問（公開情報の確認質問を自社商材向けに具体化）",
      "3. 競合・既存受注状況および提案リスク（未確認事項・ポータル未直リンク等）",
      "```",
      "",
      "## 全体サマリ（対象範囲）",
      "",
      "- 対象自治体数: " + targetCities.length + "自治体",
      "- 営業仮説: 計" + targetProposals.length + "件（新規提案候補 " + newProps.length + "件［急ぎ " + urgentCount + " / 仕込み " + nurtureCount + "］ / 既発注・フォロー " + orderedCount + "件）",
      "- 公開入札記録: " + targetBids.length + "件（実在未確認フラグ除外）",
      "- 公開議会記録: 計" + cStats.total + "件（答弁確認済 " + cStats.confirmed + " / 質問まで確認 " + cStats.provisional + " / 題名のみ確認 " + cStats.unknown + " / 答弁なし・取り下げ等 " + cStats.withdrawn + "）",
      "",
      "### 自治体別一覧",
      "",
      "| 自治体 | 新規候補（急ぎ/仕込み） | 既発注・フォロー | 入札件数 | 議会（確認済/計） | 施政方針 | 予算 |",
      "|---|---|---|---:|---:|---|---|"
    ];

    targetCities.forEach(function (c) {
      const cpList = targetProposals.filter(function (p) { return p.cityId === c.cityId; });
      const cNew = cpList.filter(function (p) { return !isOrderedProposal(p); });
      const cUrg = cNew.filter(function (p) { return p.aiState === "urgent"; }).length;
      const cNur = cNew.length - cUrg;
      const cOrd = cpList.length - cNew.length;
      const cBidCnt = targetBids.filter(function (b) { return b.cityId === c.cityId; }).length;
      const cc = mdCouncilCounts(targetCouncils.filter(function (x) { return x.cityId === c.cityId; }));
      const pl = planByCity.get(c.cityId) || {};
      const mpRaw = (pl.mayorPolicy && pl.mayorPolicy.status) || "";
      const mpSt = ((POLICY_STATUS_META[mpRaw] && POLICY_STATUS_META[mpRaw].label) || "施政方針: 未確認").replace("施政方針: ", "");
      const bu = budgetByCity.get(c.cityId) || {};
      const buSt = ((BUDGET_STATUS_META[bu.status] && BUDGET_STATUS_META[bu.status].label) || "予算: 未確認").replace("予算: ", "");
      lines.push(
        "| " + c.name + "（`" + c.cityId + "`） | " + cNew.length + "件（" + cUrg + "/" + cNur + "） | " +
        cOrd + "件 | " + cBidCnt + "件 | " + cc.confirmed + "/" + cc.total + " | " + mpSt + " | " + buSt + " |"
      );
    });

    lines.push("");

    targetCities.forEach(function (c, idx) {
      lines.push("---");
      lines.push("");
      lines.push("## " + (idx + 1) + ". " + c.name + "（" + c.cityId + "）");
      lines.push("");
      const planObj = planByCity.get(c.cityId) || null;
      const budgetObj = budgetByCity.get(c.cityId) || null;
      lines = lines.concat(renderMdPlanBudgetBlock(c.cityId, c.name, planObj, budgetObj));

      const cityProps = targetProposals.filter(function (p) { return p.cityId === c.cityId; });
      const cityNew = cityProps.filter(function (p) { return !isOrderedProposal(p); }).sort(function (a, b) {
        const ra = a.aiState === "urgent" ? 0 : 1;
        const rb = b.aiState === "urgent" ? 0 : 1;
        if (ra !== rb) return ra - rb;
        return String(a.id || "").localeCompare(String(b.id || ""));
      });
      const cityOrd = cityProps.filter(function (p) { return isOrderedProposal(p); });

      lines.push("### 営業仮説一覧（計" + cityProps.length + "件：新規候補 " + cityNew.length + "件 / 既発注・フォロー " + cityOrd.length + "件）");
      lines.push("");
      lines.push("#### 新規提案候補（急ぎ・仕込み）");
      lines.push("");
      if (!cityNew.length) {
        lines.push("該当なし（本自治体の登録仮説は既発注・フォロー枠のみです）。");
        lines.push("");
      } else {
        cityNew.forEach(function (p) {
          lines = lines.concat(renderMdProposalBlock(p, planObj, budgetObj, bidByCno, councilIdxById));
        });
      }

      lines.push("#### 既発注・フォロー（新規提案候補から除外）");
      lines.push("");
      lines.push("> **【既発注分離明示】** 以下の仮説は既に落札・発注済みの案件を含むため、新規提案候補から分離しています。保守・次年度更新・未発注次工程の確認フォローとして扱ってください。");
      lines.push("");
      if (!cityOrd.length) {
        lines.push("該当なし。");
        lines.push("");
      } else {
        cityOrd.forEach(function (p) {
          lines = lines.concat(renderMdProposalBlock(p, planObj, budgetObj, bidByCno, councilIdxById));
        });
      }

      const cityCouncils = targetCouncils.filter(function (x) { return x.cityId === c.cityId; });
      lines = lines.concat(renderMdCityCouncilSummary(c.cityId, cityCouncils));

      const cityBids = bidsAll.filter(function (b) { return b.cityId === c.cityId; });
      const cityEx = bidsExceptions.filter(function (ex) { return ex.cityId === c.cityId; });
      lines = lines.concat(renderMdCityBidSummary(cityBids, cityEx));
    });

    return lines.join("\n").replace(/\n+$/, "") + "\n";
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

    setCopilotExportBusy(true, scopeLabel + "の議会詳細原典リンクを取得しています...");
    try {
      const fetchInfo = await ensureCouncilDetailsForExport(resolvedCity);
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
    const item = detailItem || baseItem;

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
            '<div class="kv-item"><p class="kv-label">種別</p><p class="kv-value">' + escapeHtml(detailItem.category || "未記載") + '</p></div>' +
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
            '<div class="kv-item"><p class="kv-label">出典URL</p><p class="kv-value">' + renderExternalLink(detailItem.officialUrl, detailItem.sourceTitle || detailItem.officialUrl, "", "council") + '</p></div>' +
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
      const planKeyLabels = {
        comprehensivePlan: "総合計画",
        dxPlan: "DX推進計画",
        mayorPolicy: "施政方針",
        masterPlanPeriods: "都市計画マスタープラン期間"
      };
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
            '<div class="badge-row">' + renderBudgetStatusBadge(b.status) + '<span class="tag">' + escapeHtml(b.budgetType || "区分未確認") + '</span>' + renderSpecificityBadge(b.officialUrl, "budgets") + '</div>' +
            '<p class="evidence-item-title">' + escapeHtml(b.title || "予算概要未記載") + '</p>' +
            '<p class="evidence-item-meta">金額記載: <strong>' + escapeHtml(b.amount || "未確認") + '</strong> ／ 部署: ' + escapeHtml(b.dept || "未確認") + '</p>' +
            '<div class="evidence-item-actions">' +
              (safeHttpUrl(b.officialUrl)
                ? renderExternalLink(b.officialUrl, "公式予算資料", "", "budgets")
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
        bidRefs.map(function (cno) {
          const b = findBidByControlNo(cno);
          if (!b) {
            return '<div class="evidence-item"><p class="evidence-item-meta">参照先未確認: 管理番号 ' + escapeHtml(cno) + '</p></div>';
          }
          const isPortal = classifyUrlSpecificity(b.officialUrl, "bids") === "portal";
          const portalBtn = isPortal ? renderBidPortalCopyButton(b, "管理番号コピー＋ポータルを開く") : "";
          return '<div class="evidence-item">' +
            '<div class="badge-row">' +
              '<span class="tag">管理番号: ' + escapeHtml(b.controlNo) + '</span>' +
              '<span class="tag">' + escapeHtml(b.openDate || "開札日未確認") + '</span>' +
              renderSpecificityBadge(b.officialUrl, "bids") +
            '</div>' +
            '<p class="evidence-item-title">' + escapeHtml(b.title || "案件名未記載") + '</p>' +
            '<p class="evidence-item-meta">落札者: ' + escapeHtml(b.winner || "未確認") + ' ／ 金額: ' + escapeHtml(formatBidAmount(b.amount)) + '（' + escapeHtml(b.priceBasis || "区分未確認") + '）</p>' +
            '<div class="evidence-item-actions">' +
              '<button type="button" class="btn btn-secondary" data-modal-open-bid="' + escapeHtml(b.recordKey || b.controlNo) + '">入札詳細を見る</button>' +
              (portalBtn || renderExternalLink(b.officialUrl, "原典を開く", "", "bids")) +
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

  function openBidDetailModal(bidKey, opts) {
    const options = opts || {};
    const wasOpen = state.modal.open;
    const shouldPushHistory = !options.fromStack && (!wasOpen || Boolean(options.pushCurrent));
    if (options.pushCurrent) {
      pushCurrentModalToStack();
    } else if (!options.fromStack) {
      state.modal.stack = [];
    }

    const items = (state.data.bids && state.data.bids.items) || [];
    const b = items.find(function (x) {
      return x.recordKey === bidKey || x.controlNo === bidKey;
    });
    if (!b) return;

    state.modal.type = "bid";
    state.modal.itemId = b.recordKey || b.controlNo || bidKey;
    state.modal.cityId = b.cityId;

    const participants = Array.isArray(b.participants) ? b.participants : [];
    let partHtml = '<p class="muted-text">この案件の応札者一覧データは未収録です。</p>';
    if (participants.length > 0) {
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

    const isPortal = classifyUrlSpecificity(b.officialUrl, "bids") === "portal";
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

    const relatedProps = (b.controlNo && state.backlinks.bidToProposals.get(b.controlNo)) || [];

    const bodyHtml =
      qualityWarnHtml +
      '<div class="badge-row">' +
        '<span class="badge badge-info">' + escapeHtml(getCityName(b.cityId)) + '</span>' +
        '<span class="tag">' + escapeHtml(b.openDate || "開札日未確認") + '</span>' +
        '<span class="tag">' + escapeHtml(b.category || "区分未確認") + '</span>' +
        renderSpecificityBadge(b.officialUrl, "bids") +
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
          '<div class="kv-item"><p class="kv-label">出典URL</p><p class="kv-value">' + renderExternalLink(b.officialUrl, b.officialUrl, "", "bids") + '</p>' + portalGuideHtml + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="modal-section">' +
        '<h3 class="modal-section-title">応札参加者（' + escapeHtml(String(participants.length)) + '者）</h3>' +
        partHtml +
      '</div>' +
      renderRelatedProposalsSectionHtml(relatedProps) +
      verificationNoteHtml;

    openModal(getCityName(b.cityId) + " / 入札詳細", b.title || "入札詳細", bodyHtml, "", {
      pushHistory: shouldPushHistory
    });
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
    ["bid-city", "bid-category"].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.addEventListener("change", readBidControlsAndSyncUrl);
    });
    const bidReset = document.getElementById("btn-bid-reset");
    if (bidReset) {
      bidReset.addEventListener("click", function () {
        ["bid-city", "bid-category", "bid-q"].forEach(function (id) {
          const el = document.getElementById(id);
          if (el) el.value = "";
        });
        readBidControlsAndSyncUrl();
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
    loadInitialLayers(false);
  });
})();
