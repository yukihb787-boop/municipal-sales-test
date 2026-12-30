/* Public Eye View & Routing Layer: header, hash routing, core views, modals, event wiring, bootstrap */
(function () {
  "use strict";

  const APP = (typeof window !== "undefined" && window.PublicEyeApp) || null;
  if (!APP) {
    throw new Error("PublicEyeApp is not loaded. Ensure assets/app-data.js and assets/app-notes.js load before assets/app.js.");
  }

  const {
    ACTIVITY_SORT_DEFAULT, BID_PAGE_SIZE, CITY_ID_SET, CITY_ORDER,
    COMPANIES_PAGE_SIZE, COMPANIES_SORT_DEFAULT,
    COUNCIL_PAGE_SIZE, COUNCIL_SORT_DEFAULT, COUNCIL_STATUS_META,
    aggregateCompaniesFromBids,
    buildActivityRows, classifyActivityAlert, classifyUrlSpecificity,
    collectAvailableFiscalYears,
    escapeHtml, findBidByRef, formatAmountBasis, formatBidAmount,
    formatBidExceptionMetaText, formatCompactDate, formatContractStatus,
    formatExceptionStatus, formatFiscalYearLabel, formatMeetingDate, formatPercent,
    formatProgressDisplay, formatSessionKey, getBidItemFiscalYear, getBidKey, getBidSearchHay,
    getBidVerificationMeta, getCityName, getCouncilItemFiscalYear, getCouncilSearchHay,
    getDecisionLabel, getEffectiveCouncilStatus, getLatestConfirmedSessionKey,
    getMergedBidRecord, getProposalEvidenceCounts, groupCitiesByPrefectureAndRegion,
    handleCopyAndOpenBidPortal,
    holidayShiftDaysForInterval, isOrderedProposal, isWithdrawnCouncil,
    loadCityBidDetail, loadCityCouncilDetail, loadInitialLayers,
    loadProductKeywords, migrateCheckedArrayForProposal,
    normalizeActivitySortMode, normalizeCheckQuestions,
    renderBidPortalCopyButton, renderBudgetSourcesAndItemsHtml,
    renderBudgetStatusBadge, renderConfidenceBadge, renderCouncilStatusBadge,
    renderExternalLink, renderOfflineSaveUi, renderPlanSectionMetaAndLinks,
    renderPolicyStatusBadge, renderProposalStateBadge,
    renderProposalSummary30Html, renderSpecificityBadge,
    renderVerificationNoteDisclosure, safeHttpUrl, saveAllCitiesOffline,
    shiftDateIfInHolidayWindow, showToast, sortActivityRows,
    sortBidsByOpenDateDesc, sortCouncilByDateDesc, sortCouncilItems,
    splitQueryTokens, state, summarizeActivityRows, updateHeaderHeightVar,
    updateOfflineBanner,
    applyActivityParamsToControls, applyProductKeywordsSearch,
    captureProposalModalDraft, downloadNotesJson, exportNotesMarkdown,
    flushPendingMemoAutosave, handleCopilotMdExport, importNotesJsonFile,
    loadAllCouncilDetailsAndDiagnose, openProposalDetailModal,
    readActivityControlsAndSyncUrl, renderActivity, renderMaintenance,
    renderProductKeywordsSection, runSelfDiagnostics
  } = APP;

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
    if (pathPart === "companies") return { view: "companies", cityId: "", params: params };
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
        const defaultSort = view === "activity"
          ? ACTIVITY_SORT_DEFAULT
          : (view === "companies" ? COMPANIES_SORT_DEFAULT : COUNCIL_SORT_DEFAULT);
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
    const viewIds = ["home", "city", "council", "proposals", "bids", "companies", "maintenance", "activity"];
    viewIds.forEach(function (v) {
      const el = document.getElementById("view-" + v);
      if (el) el.classList.toggle("hidden", parsed.view !== v);
    });

    const activeTab = parsed.view === "city"
      ? "home"
      : (parsed.view === "activity"
        ? "maintenance"
        : (parsed.view === "companies"
          ? (state.nav.prevView === "maintenance" ? "maintenance" : "bids")
          : parsed.view));
    document.querySelectorAll("[data-tab]").forEach(function (btn) {
      const isAct = btn.getAttribute("data-tab") === activeTab;
      btn.setAttribute("aria-selected", isAct ? "true" : "false");
    });

    if (parsed.view === "home") {
      applyHomeParams(parsed.params);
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
    } else if (parsed.view === "companies") {
      applyCompaniesParamsToControls(parsed.params);
      renderCompanies();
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

  function applyHomeParams(params) {
    const p = params || {};
    const rawFy = typeof p.fy === "string" ? p.fy.trim() : "";
    state.homeFy = /^\d{4}$/.test(rawFy) ? rawFy : "";
  }

  function renderHome() {
    const fyBarEl = document.getElementById("home-fy-bar");
    const summaryEl = document.getElementById("home-summary");
    const gridEl = document.getElementById("home-city-grid");
    const cityCountEl = document.getElementById("home-city-count");

    const allCouncilItems = (state.data.councilIndex && state.data.councilIndex.items) || [];
    const proposalItems = (state.data.proposals && state.data.proposals.items) || [];
    const allBidItems = (state.data.bids && state.data.bids.items) || [];
    const planItems = (state.data.plans && state.data.plans.items) || [];
    const budgetItems = (state.data.budgets && state.data.budgets.items) || [];
    const manifest = state.data.manifest;

    const availableFys = collectAvailableFiscalYears(allBidItems, allCouncilItems);
    const selectedFyNum = state.homeFy && availableFys.indexOf(Number(state.homeFy)) !== -1
      ? Number(state.homeFy)
      : null;
    const isFyFiltered = selectedFyNum !== null;

    if (fyBarEl) {
      const selectedValue = isFyFiltered ? String(selectedFyNum) : "";
      const fyOptions = [
        '<option value=""' + (!isFyFiltered ? ' selected' : '') + '>全年度</option>'
      ].concat(availableFys.map(function (fy) {
        const fyStr = String(fy);
        const isSel = selectedFyNum === fy;
        return '<option value="' + escapeHtml(fyStr) + '"' + (isSel ? ' selected' : '') + '>' +
          escapeHtml(formatFiscalYearLabel(fy)) + '</option>';
      }));
      fyBarEl.innerHTML =
        '<div class="home-fy-control">' +
          '<label class="home-fy-label" for="home-fy-select">年度</label>' +
          '<select id="home-fy-select" class="home-fy-select" name="home-fy">' +
            fyOptions.join("") +
          '</select>' +
        '</div>' +
        (isFyFiltered
          ? '<p class="home-fy-note" id="home-fy-note">表示中: <strong>' + escapeHtml(formatFiscalYearLabel(selectedFyNum)) +
            '</strong>（' + escapeHtml(String(selectedFyNum)) + '年4月〜' + escapeHtml(String(selectedFyNum + 1)) +
            '年3月）の議会・入札件数　※営業仮説・計画・予算は年度対象外（全期間）</p>'
          : "");
      const fySelectEl = document.getElementById("home-fy-select");
      if (fySelectEl) {
        fySelectEl.value = selectedValue;
      }
    }

    const councilItems = isFyFiltered
      ? allCouncilItems.filter(function (it) { return getCouncilItemFiscalYear(it) === selectedFyNum; })
      : allCouncilItems;
    const bidItems = isFyFiltered
      ? allBidItems.filter(function (b) { return getBidItemFiscalYear(b) === selectedFyNum; })
      : allBidItems;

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
      const fyBadgeHtml = isFyFiltered
        ? '<span class="badge badge-info">' + escapeHtml(formatFiscalYearLabel(selectedFyNum)) + '</span> '
        : "";
      const propScopeNote = isFyFiltered ? '・全期間' : '';
      summaryEl.innerHTML =
        '<div class="compact-status">' +
          '<div class="compact-status-main">' +
            '<span>' + fyBadgeHtml + '<strong>議会 ' + escapeHtml(String(cStat.total)) + '件</strong></span>' +
            '<span><strong>仮説 ' + escapeHtml(String(proposalItems.length)) + '件</strong><span class="compact-status-paren">（新規' + escapeHtml(String(newProposals.length)) + '・既発注' + escapeHtml(String(orderedProposals.length)) + propScopeNote + '）</span></span>' +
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
      const prefGroups = groupCitiesByPrefectureAndRegion(CITY_ORDER);

      const renderCityCardHtml = function (city) {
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
          "新規" + pNew + (pUrgent > 0 ? "（急ぎ" + pUrgent + "）" : "") + " / 既発注" + pOrd +
          (isFyFiltered ? "（年度対象外）" : "");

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
            '<h4 class="city-card-name">' + escapeHtml(getCityName(cid)) + '</h4>' +
            '<div class="badge-row">' + policyBadge + budgetBadge + '</div>' +
          '</div>' +
          (highlightBadges.length ? '<div class="badge-row city-card-highlights">' + highlightBadges.join("") + '</div>' : "") +
          '<div class="city-metrics">' +
            '<div class="metric-box">' +
              '<span class="metric-box-label">営業仮説' + (isFyFiltered ? '（全期間）' : '') + '</span>' +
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
              '<span class="metric-box-sub">' + (isFyFiltered ? escapeHtml(formatFiscalYearLabel(selectedFyNum)) : '落札記録') + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="city-card-foot">' +
            '<button type="button" class="btn btn-primary btn-block" data-open-city="' + escapeHtml(cid) + '">' + escapeHtml(getCityName(cid)) + 'の詳細を見る</button>' +
          '</div>' +
        '</article>';
      };

      gridEl.innerHTML = prefGroups.map(function (pg) {
        const regionsHtml = pg.regions.map(function (rg) {
          return '<div class="region-group" data-region-group="' + escapeHtml(rg.region) + '">' +
            '<div class="region-group-head">' +
              '<h3 class="region-group-title">' + escapeHtml(rg.region) + '</h3>' +
              '<span class="region-group-count">' + escapeHtml(String(rg.cities.length)) + '自治体</span>' +
            '</div>' +
            '<div class="city-grid">' + rg.cities.map(renderCityCardHtml).join("") + '</div>' +
          '</div>';
        }).join("");

        return '<section class="pref-group" data-pref-group="' + escapeHtml(pg.prefectureCode) + '" aria-label="' + escapeHtml(pg.prefectureName) + '">' +
          '<div class="pref-group-head">' +
            '<h3 class="pref-group-title">' + escapeHtml(pg.prefectureName) + '</h3>' +
            '<span class="meta-pill">' + escapeHtml(String(pg.cityCount)) + '自治体</span>' +
          '</div>' +
          regionsHtml +
        '</section>';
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
     12b. View 8: Companies (落札企業一覧・入札indexから遅延集約)
     ========================================================================== */
  function getAggregatedCompanies() {
    const bidItems = (state.data.bids && state.data.bids.items) || [];
    const sc = state.searchCache;
    if (sc && sc.companiesSourceRef === bidItems) {
      return sc.companiesList;
    }
    const aggregated = aggregateCompaniesFromBids(bidItems, CITY_ORDER);
    if (sc) {
      sc.companiesSourceRef = bidItems;
      sc.companiesList = aggregated;
    }
    return aggregated;
  }

  function applyCompaniesParamsToControls(params) {
    const p = params || {};
    state.companiesFilter = {
      q: p.q || "",
      sort: p.sort === "latest" ? "latest" : COMPANIES_SORT_DEFAULT
    };
    const qEl = document.getElementById("companies-q");
    if (qEl && !state.ime.companies && qEl.value !== state.companiesFilter.q) {
      qEl.value = state.companiesFilter.q;
    }
    syncCompaniesSortUi();
  }

  function syncCompaniesSortUi() {
    document.querySelectorAll("[data-companies-sort]").forEach(function (btn) {
      const isAct = btn.getAttribute("data-companies-sort") === state.companiesFilter.sort;
      btn.setAttribute("aria-pressed", isAct ? "true" : "false");
    });
    const backBtn = document.getElementById("btn-companies-back");
    if (backBtn) {
      backBtn.textContent = state.nav.prevView === "maintenance" ? "← 点検タブへ" : "← 入札検索へ";
    }
  }

  function readCompaniesControlsAndSyncUrl() {
    const qEl = document.getElementById("companies-q");
    state.companiesFilter = {
      q: qEl ? qEl.value.trim() : "",
      sort: state.companiesFilter.sort === "latest" ? "latest" : COMPANIES_SORT_DEFAULT
    };
    syncCompaniesSortUi();
    const hash = buildHash("companies", state.companiesFilter);
    replaceCurrentHashState(hash);
    renderCompanies();
  }

  function renderCompanyCardHtml(c) {
    const cityTags = (c.cityIds || []).map(function (cid) {
      return '<span class="badge badge-info">' + escapeHtml(getCityName(cid)) + '</span>';
    }).join("");
    const catTags = (c.categories || []).map(function (cat) {
      return '<span class="tag">' + escapeHtml(cat) + '</span>';
    }).join("");
    const verifBadges = [];
    if (c.verifiedCount > 0) {
      verifBadges.push('<span class="badge badge-confirmed">照合済 ' + escapeHtml(String(c.verifiedCount)) + '件</span>');
    }
    if (c.unverifiedCount > 0) {
      verifBadges.push('<span class="badge badge-warn">原票未照合 ' + escapeHtml(String(c.unverifiedCount)) + '件</span>');
    }
    if (c.otherStatusCount > 0) {
      verifBadges.push('<span class="badge badge-unknown">その他 ' + escapeHtml(String(c.otherStatusCount)) + '件</span>');
    }
    const targetHash = c.isUnknownWinner ? "#bids" : buildHash("bids", { q: c.winner });
    return '<article class="company-card" data-company-card="' + escapeHtml(c.winner) + '">' +
      '<div class="company-card-head">' +
        '<h3 class="company-card-name">' + escapeHtml(c.winner) + '</h3>' +
        '<div class="badge-row">' +
          '<span class="badge badge-ok">落札 ' + escapeHtml(String(c.winCount)) + '件</span>' +
          '<span class="tag">最新開札: ' + escapeHtml(c.latestOpenDate || "未確認") + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="company-card-meta">' + verifBadges.join("") + '</div>' +
      '<div class="company-card-meta">' + cityTags + catTags + '</div>' +
      '<div class="company-card-foot">' +
        '<button type="button" class="btn btn-secondary" data-nav-hash="' + escapeHtml(targetHash) + '">この企業の入札を見る →</button>' +
      '</div>' +
    '</article>';
  }

  function renderCompanies() {
    const metaEl = document.getElementById("companies-result-meta");
    const listEl = document.getElementById("companies-list");
    const moreWrap = document.getElementById("companies-more-wrap");
    const moreBtn = document.getElementById("btn-companies-more");

    syncCompaniesSortUi();

    const allCompanies = getAggregatedCompanies();
    const totalBidCount = ((state.data.bids && state.data.bids.items) || []).length;
    const f = state.companiesFilter;
    const filterKey = JSON.stringify(f);
    if (filterKey !== state.companiesFilterKey) {
      state.companiesFilterKey = filterKey;
      state.companiesLimit = COMPANIES_PAGE_SIZE;
    }

    const tokens = splitQueryTokens(f.q);
    let filtered = tokens.length > 0
      ? allCompanies.filter(function (c) {
          const hay = c.winner.toLowerCase();
          for (let i = 0; i < tokens.length; i += 1) {
            if (hay.indexOf(tokens[i]) === -1) return false;
          }
          return true;
        })
      : allCompanies.slice();

    if (f.sort === "latest") {
      filtered = filtered.slice().sort(function (a, b) {
        if (a.latestOpenDate !== b.latestOpenDate) {
          if (a.latestOpenDate && b.latestOpenDate) return b.latestOpenDate.localeCompare(a.latestOpenDate);
          return a.latestOpenDate ? -1 : 1;
        }
        if (b.winCount !== a.winCount) return b.winCount - a.winCount;
        return a.winner.localeCompare(b.winner, "ja");
      });
    }

    const visible = filtered.slice(0, state.companiesLimit);

    if (metaEl) {
      const shownText = visible.length < filtered.length
        ? "全" + allCompanies.length + "社中 " + filtered.length + "社ヒット（" + visible.length + "社表示中・入札計" + totalBidCount + "件）"
        : "全" + allCompanies.length + "社中 " + filtered.length + "社表示（入札計" + totalBidCount + "件）";
      metaEl.textContent = shownText;
    }

    if (listEl) {
      if (filtered.length === 0) {
        listEl.innerHTML =
          '<div class="empty-state">' +
            '<p><strong>条件に合う企業が見つかりません。</strong></p>' +
            '<p>表記ゆれ（株式会社／（株）等）や対象外区分により表示されない場合があります。</p>' +
          '</div>';
      } else {
        listEl.innerHTML = visible.map(renderCompanyCardHtml).join("");
      }
    }

    if (moreWrap && moreBtn) {
      const remaining = filtered.length - visible.length;
      if (remaining > 0) {
        const nextChunk = Math.min(COMPANIES_PAGE_SIZE, remaining);
        moreBtn.textContent = "もっと見る（あと" + remaining + "社中 " + nextChunk + "社を表示）";
        moreWrap.classList.remove("hidden");
      } else {
        moreWrap.classList.add("hidden");
      }
    }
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

    // Home fiscal year dropdown
    const homeFyBar = document.getElementById("home-fy-bar");
    if (homeFyBar) {
      homeFyBar.addEventListener("change", function (ev) {
        const selectEl = ev.target && ev.target.closest ? ev.target.closest("#home-fy-select") : null;
        if (!selectEl) return;
        const fy = selectEl.value || "";
        state.homeFy = /^\d{4}$/.test(fy) ? fy : "";
        const hash = buildHash("home", state.homeFy ? { fy: state.homeFy } : null);
        replaceCurrentHashState(hash);
        renderHome();
      });
    }

    // Companies navigation & controls (#bids / #maintenance <-> #companies)
    const bidsToCompanies = document.getElementById("btn-bids-to-companies");
    if (bidsToCompanies) {
      bidsToCompanies.addEventListener("click", function (ev) {
        ev.preventDefault();
        navigateToHash("#companies", false);
      });
    }
    const maintToCompanies = document.getElementById("btn-maint-to-companies");
    if (maintToCompanies) {
      maintToCompanies.addEventListener("click", function (ev) {
        ev.preventDefault();
        navigateToHash("#companies", false);
      });
    }
    const companiesBack = document.getElementById("btn-companies-back");
    if (companiesBack) {
      companiesBack.addEventListener("click", function () {
        const fallbackHash = state.nav.prevView === "maintenance" ? "#maintenance" : "#bids";
        if (
          (state.nav.prevView === "bids" || state.nav.prevView === "maintenance") &&
          state.nav.currentId > 1 &&
          window.history &&
          window.history.length > 1
        ) {
          window.history.back();
        } else {
          const savedY = state.nav.scrollByRoute[fallbackHash] || 0;
          navigateToHash(fallbackHash, false, { scrollMode: "restore", scrollY: savedY });
        }
      });
    }
    const companiesForm = document.getElementById("companies-filter-form");
    if (companiesForm) {
      companiesForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        readCompaniesControlsAndSyncUrl();
      });
    }
    const companiesQ = document.getElementById("companies-q");
    if (companiesQ) {
      companiesQ.addEventListener("compositionstart", function () { state.ime.companies = true; });
      companiesQ.addEventListener("compositionend", function () {
        state.ime.companies = false;
        readCompaniesControlsAndSyncUrl();
      });
      companiesQ.addEventListener("input", function () {
        if (state.ime.companies) return;
        if (state.debounceTimers.companies) window.clearTimeout(state.debounceTimers.companies);
        state.debounceTimers.companies = window.setTimeout(readCompaniesControlsAndSyncUrl, 120);
      });
    }
    const companiesReset = document.getElementById("btn-companies-reset");
    if (companiesReset) {
      companiesReset.addEventListener("click", function () {
        if (companiesQ) companiesQ.value = "";
        state.companiesFilter.sort = COMPANIES_SORT_DEFAULT;
        readCompaniesControlsAndSyncUrl();
      });
    }
    const companiesSortGroup = document.getElementById("companies-sort-group");
    if (companiesSortGroup) {
      companiesSortGroup.addEventListener("click", function (ev) {
        const btn = ev.target.closest("[data-companies-sort]");
        if (!btn) return;
        const mode = btn.getAttribute("data-companies-sort");
        state.companiesFilter.sort = mode === "latest" ? "latest" : COMPANIES_SORT_DEFAULT;
        readCompaniesControlsAndSyncUrl();
      });
    }
    const companiesMore = document.getElementById("btn-companies-more");
    if (companiesMore) {
      companiesMore.addEventListener("click", function () {
        state.companiesLimit += COMPANIES_PAGE_SIZE;
        renderCompanies();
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
          return;
        }
        const pkLoadBidsBtn = ev.target.closest("#btn-maint-pk-load-bids");
        if (pkLoadBidsBtn) {
          loadInitialLayers(true);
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

  Object.assign(APP, {
    buildHash: buildHash,
    closeModal: closeModal,
    countCouncilStatuses: countCouncilStatuses,
    getAggregatedCompanies: getAggregatedCompanies,
    openModal: openModal,
    populateStaticFilterOptions: populateStaticFilterOptions,
    pushCurrentModalToStack: pushCurrentModalToStack,
    renderCityDetail: renderCityDetail,
    renderCompanies: renderCompanies,
    renderHeaderMeta: renderHeaderMeta,
    renderHome: renderHome,
    renderProposals: renderProposals,
    replaceCurrentHashState: replaceCurrentHashState,
    syncRouteFromHash: syncRouteFromHash
  });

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
