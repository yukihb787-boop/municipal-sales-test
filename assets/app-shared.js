/* Public Eye — Shared Pure Helpers (no DOM/storage).
   Used by both browser app (assets/app.js) and Node CLI (scripts/export_brief_md.mjs).
   Reads shared labels & rules from global.APP_META (or passed meta object). */
(function (global) {
  "use strict";

  const VALID_SPECIFICITY_SET = new Set(["direct", "list", "portal"]);
  const regexCache = new WeakMap();

  function getDirectPathRegexes(rules) {
    if (!rules || typeof rules !== "object") return [];
    let cached = regexCache.get(rules);
    if (!cached) {
      cached = (rules.directPathRegexes || []).map(function (pat) {
        return new RegExp(pat, "i");
      });
      regexCache.set(rules, cached);
    }
    return cached;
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

  function classifyUrlSpecificity(url, layer, item, options) {
    const safe = safeHttpUrl(url);
    if (!safe) return "none";

    const opts = options && typeof options === "object" ? options : {};
    const meta = opts.meta || global.APP_META || {};
    const rules = meta.urlSpecificity || {};
    const statusMap = rules.directLinkStatusMap || {};
    const directPathRegexes = getDirectPathRegexes(rules);

    // 1. Data-side metadata (highest priority)
    const itemHit = lookupItemSpecificity(item, safe, layer, statusMap);
    if (itemHit) return itemHit;

    // 2. Layer-level data-side lookup when item is omitted
    if (layer === "budgets") {
      const budgetItems = Array.isArray(opts.budgetItems) ? opts.budgetItems : [];
      for (let bi = 0; bi < budgetItems.length; bi += 1) {
        const bObj = budgetItems[bi];
        const hit = lookupItemSpecificity(bObj, safe, layer, statusMap);
        if (hit) return hit;
        if (bObj && safeHttpUrl(bObj.officialUrl) === safe) return "list";
      }
    } else if (layer === "bids") {
      const bidItems = Array.isArray(opts.bidItems) ? opts.bidItems : [];
      for (let bi = 0; bi < bidItems.length; bi += 1) {
        const hit = lookupItemSpecificity(bidItems[bi], safe, layer, statusMap);
        if (hit) return hit;
      }
    } else if (layer === "council" && Array.isArray(opts.councilDetailItems)) {
      const cItems = opts.councilDetailItems;
      for (let ci = 0; ci < cItems.length; ci += 1) {
        const hit = lookupItemSpecificity(cItems[ci], safe, layer, statusMap);
        if (hit) return hit;
      }
    } else if (layer === "council" && opts.councilDetails && typeof opts.councilDetails === "object") {
      const cKeys = Object.keys(opts.councilDetails);
      for (let ki = 0; ki < cKeys.length; ki += 1) {
        const entry = opts.councilDetails[cKeys[ki]];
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
    if ((rules.portalExactPaths || []).indexOf(path) !== -1) {
      return "portal";
    }
    const containsRules = rules.portalPathContainsAndEndsWith || [];
    for (let i = 0; i < containsRules.length; i += 1) {
      const r = containsRules[i];
      if (r.contains && path.indexOf(r.contains) !== -1) {
        const ends = r.endsWith || [];
        if (ends.some(function (e) { return path.endsWith(e); })) return "portal";
      }
    }
    if ((rules.portalPathSuffixes || []).some(function (s) { return path.endsWith(s); })) {
      return "portal";
    }
    if ((rules.listFullContains || []).some(function (t) { return full.indexOf(t) !== -1; })) {
      return "list";
    }
    if (directPathRegexes.some(function (rx) { return rx.test(path); })) {
      return "direct";
    }
    if ((rules.listPathContains || []).some(function (t) { return path.indexOf(t) !== -1; })) {
      return "list";
    }

    // 4. Layer-specific rules & safe fallback (never defaults to "direct")
    if (layer === "council") {
      const cRules = rules.council || {};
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

    if ((rules.directPathSuffixes || []).some(function (s) { return path.endsWith(s); })) {
      return "direct";
    }
    return rules.defaultFallback || "list";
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

  function formatSessionKey(sessionKey) {
    if (!sessionKey) return "会期未確認";
    const m = /^(\d{4})-(\d{2})$/.exec(String(sessionKey));
    if (m) {
      return m[1] + "年" + Number(m[2]) + "月定例会";
    }
    return String(sessionKey);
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

  function formatContractStatus(status, meta) {
    const key = status || "UNKNOWN";
    const m = meta || global.APP_META || {};
    const labels = m.contractStatusLabels || {};
    return Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : String(status);
  }

  function formatAmountBasis(basis, meta) {
    const m = meta || global.APP_META || {};
    const labels = m.amountBasisLabels || {};
    return (basis && Object.prototype.hasOwnProperty.call(labels, basis))
      ? labels[basis]
      : (m.amountBasisFallback || "金額形態未確認");
  }

  function formatExceptionStatus(status, meta) {
    const key = status || "UNKNOWN";
    const m = meta || global.APP_META || {};
    const labels = m.exceptionStatusLabels || {};
    return Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : String(status);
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
        const norm = { id: id, text: text };
        if (typeof q.targetIssue === "string" && q.targetIssue.trim()) {
          norm.targetIssue = q.targetIssue.trim();
        }
        if (Array.isArray(q.productIds)) {
          const seenPids = new Set();
          const pids = [];
          q.productIds.forEach(function (rawPid) {
            if (typeof rawPid === "string") {
              const trimmed = rawPid.trim();
              if (trimmed && !seenPids.has(trimmed)) {
                seenPids.add(trimmed);
                pids.push(trimmed);
              }
            }
          });
          if (pids.length) norm.productIds = pids;
        }
        if (typeof q.followUp === "string" && q.followUp.trim()) {
          norm.followUp = q.followUp.trim();
        }
        out.push(norm);
      } else if (typeof q === "string" && q.trim()) {
        out.push({ id: pid + "_q" + String(idx + 1).padStart(2, "0"), text: q });
      }
    });
    return out;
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

  function getFiscalYearFromDate(val) {
    if (typeof val !== "string") return null;
    const trimmed = val.trim();
    const m = /^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?$/.exec(trimmed);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      return null;
    }
    return month >= 4 ? year : year - 1;
  }

  function getCouncilItemFiscalYear(item) {
    if (!item || typeof item !== "object") return null;
    const fromMeeting = getFiscalYearFromDate(item.meetingDate);
    if (fromMeeting !== null) return fromMeeting;
    return getFiscalYearFromDate(item.sessionKey);
  }

  function getBidItemFiscalYear(item) {
    if (!item || typeof item !== "object") return null;
    return getFiscalYearFromDate(item.openDate);
  }

  function formatFiscalYearLabel(fy) {
    const num = Number(fy);
    if (!Number.isInteger(num)) return String(fy || "");
    if (num >= 2019) {
      return "令和" + String(num - 2018) + "年度";
    }
    return String(num) + "年度";
  }

  function collectAvailableFiscalYears(bidItems, councilItems) {
    const fySet = new Set();
    (Array.isArray(bidItems) ? bidItems : []).forEach(function (b) {
      const fy = getBidItemFiscalYear(b);
      if (fy !== null) fySet.add(fy);
    });
    (Array.isArray(councilItems) ? councilItems : []).forEach(function (c) {
      const fy = getCouncilItemFiscalYear(c);
      if (fy !== null) fySet.add(fy);
    });
    return Array.from(fySet).sort(function (a, b) { return b - a; });
  }

  function groupCitiesByPrefectureAndRegion(cities) {
    const list = Array.isArray(cities) ? cities : [];
    const prefMap = new Map();
    list.forEach(function (city) {
      if (!city || typeof city !== "object") return;
      const prefCode = typeof city.prefectureCode === "string" && city.prefectureCode.trim()
        ? city.prefectureCode.trim()
        : "99";
      const prefName = typeof city.prefectureName === "string" && city.prefectureName.trim()
        ? city.prefectureName.trim()
        : "その他";
      const regionName = typeof city.region === "string" && city.region.trim()
        ? city.region.trim()
        : "その他";
      let prefGroup = prefMap.get(prefCode);
      if (!prefGroup) {
        prefGroup = {
          prefectureCode: prefCode,
          prefectureName: prefName,
          cityCount: 0,
          regionMap: new Map(),
          regions: []
        };
        prefMap.set(prefCode, prefGroup);
      }
      let regGroup = prefGroup.regionMap.get(regionName);
      if (!regGroup) {
        regGroup = { region: regionName, cities: [] };
        prefGroup.regionMap.set(regionName, regGroup);
        prefGroup.regions.push(regGroup);
      }
      regGroup.cities.push(city);
      prefGroup.cityCount += 1;
    });
    return Array.from(prefMap.values())
      .sort(function (a, b) {
        return a.prefectureCode.localeCompare(b.prefectureCode);
      })
      .map(function (pg) {
        return {
          prefectureCode: pg.prefectureCode,
          prefectureName: pg.prefectureName,
          cityCount: pg.cityCount,
          regions: pg.regions
        };
      });
  }

  function aggregateCompaniesFromBids(bidItems, cityOrder) {
    const list = Array.isArray(bidItems) ? bidItems : [];
    const cityRank = new Map();
    if (Array.isArray(cityOrder)) {
      cityOrder.forEach(function (c, idx) {
        const cid = typeof c === "string" ? c : (c && c.cityId);
        if (cid && !cityRank.has(cid)) cityRank.set(cid, idx);
      });
    }
    const map = new Map();
    list.forEach(function (b) {
      if (!b || typeof b !== "object") return;
      const rawWinner = typeof b.winner === "string" ? b.winner.trim() : "";
      const isUnknown = !rawWinner;
      const key = isUnknown ? "__UNKNOWN_WINNER__" : rawWinner;
      let entry = map.get(key);
      if (!entry) {
        entry = {
          winner: isUnknown ? "（落札者未記載）" : rawWinner,
          isUnknownWinner: isUnknown,
          winCount: 0,
          citySet: new Set(),
          categorySet: new Set(),
          latestOpenDate: "",
          verifiedCount: 0,
          unverifiedCount: 0,
          otherStatusCount: 0
        };
        map.set(key, entry);
      }
      entry.winCount += 1;
      if (b.cityId) entry.citySet.add(b.cityId);
      if (b.category) entry.categorySet.add(b.category);
      const dKey = parseOpenDateSortKey(b.openDate);
      if (dKey && (!entry.latestOpenDate || dKey > entry.latestOpenDate)) {
        entry.latestOpenDate = dKey;
      }
      const vs = b.verificationStatus;
      if (vs === "VERIFIED" || vs === "VERIFIED_CORRECTED") {
        entry.verifiedCount += 1;
      } else if (vs === "UNVERIFIED") {
        entry.unverifiedCount += 1;
      } else {
        entry.otherStatusCount += 1;
      }
    });

    return Array.from(map.values()).map(function (entry) {
      const cityIds = Array.from(entry.citySet).sort(function (a, b) {
        const ra = cityRank.has(a) ? cityRank.get(a) : 9999;
        const rb = cityRank.has(b) ? cityRank.get(b) : 9999;
        if (ra !== rb) return ra - rb;
        return a.localeCompare(b);
      });
      const categories = Array.from(entry.categorySet).sort();
      return {
        winner: entry.winner,
        isUnknownWinner: entry.isUnknownWinner,
        winCount: entry.winCount,
        cityIds: cityIds,
        categories: categories,
        latestOpenDate: entry.latestOpenDate,
        verifiedCount: entry.verifiedCount,
        unverifiedCount: entry.unverifiedCount,
        otherStatusCount: entry.otherStatusCount
      };
    }).sort(function (a, b) {
      if (b.winCount !== a.winCount) return b.winCount - a.winCount;
      if (a.latestOpenDate !== b.latestOpenDate) {
        if (a.latestOpenDate && b.latestOpenDate) return b.latestOpenDate.localeCompare(a.latestOpenDate);
        return a.latestOpenDate ? -1 : 1;
      }
      return a.winner.localeCompare(b.winner, "ja");
    });
  }

  global.PublicEyeShared = {
    safeHttpUrl: safeHttpUrl,
    lookupItemSpecificity: lookupItemSpecificity,
    classifyUrlSpecificity: classifyUrlSpecificity,
    findPlanSourceForRef: findPlanSourceForRef,
    buildPdfPageUrl: buildPdfPageUrl,
    formatPdfPageBadgeText: formatPdfPageBadgeText,
    formatSessionKey: formatSessionKey,
    isOrderedProposal: isOrderedProposal,
    isWithdrawnCouncil: isWithdrawnCouncil,
    getEffectiveCouncilStatus: getEffectiveCouncilStatus,
    compareCouncilByDateDesc: compareCouncilByDateDesc,
    sortCouncilByDateDesc: sortCouncilByDateDesc,
    parseOpenDateSortKey: parseOpenDateSortKey,
    sortBidsByOpenDateDesc: sortBidsByOpenDateDesc,
    formatProgressDisplay: formatProgressDisplay,
    formatBidAmount: formatBidAmount,
    formatContractStatus: formatContractStatus,
    formatAmountBasis: formatAmountBasis,
    formatExceptionStatus: formatExceptionStatus,
    normalizeCheckQuestions: normalizeCheckQuestions,
    expandBidDetailItem: expandBidDetailItem,
    getFiscalYearFromDate: getFiscalYearFromDate,
    getCouncilItemFiscalYear: getCouncilItemFiscalYear,
    getBidItemFiscalYear: getBidItemFiscalYear,
    formatFiscalYearLabel: formatFiscalYearLabel,
    collectAvailableFiscalYears: collectAvailableFiscalYears,
    groupCitiesByPrefectureAndRegion: groupCitiesByPrefectureAndRegion,
    aggregateCompaniesFromBids: aggregateCompaniesFromBids
  };
})(typeof window !== "undefined" ? window : globalThis);
