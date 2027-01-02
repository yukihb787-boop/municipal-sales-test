/* Public Eye Notes & Maintenance Layer: visit memos, settings, import/export, Copilot MD export UI, diagnostics */
(function () {
  "use strict";

  const APP = (typeof window !== "undefined" && window.PublicEyeApp) || null;
  if (!APP) {
    throw new Error("PublicEyeApp is not loaded. Ensure assets/app-data.js loads before assets/app-notes.js.");
  }

  const {
    ACTIVITY_ALERT_META,
    ACTIVITY_LAYER_DEFS,
    APP_EXPORT_SCRIPT_PATH,
    APP_META,
    BLOCKED_BID_STATUS_SET,
    CITY_ID_SET,
    CITY_ORDER,
    COUNCIL_STATUS_ORDER,
    DECISION_OPTIONS,
    OFFLINE_SAVE_CONCURRENCY,
    PLAN_KEY_LABELS,
    PRODUCT_PRIORITY_META,
    PRODUCT_PRIORITY_RANK,
    STORAGE_KEYS,
    SafeStorage,
    buildActivityRows,
    buildPdfPageUrl,
    classifyUrlSpecificity,
    copyToClipboard,
    escapeHtml,
    findBidByRef,
    findBudgetByCityId,
    findCouncilIndexById,
    findPlanByRef,
    findPlanSourceForRef,
    formatAmountBasis,
    formatBidAmount,
    formatContractStatus,
    formatExceptionStatus,
    formatMeetingDate,
    formatPdfPageBadgeText,
    formatPercent,
    formatProgressDisplay,
    formatSessionKey,
    formatShortMonthDayTime,
    getCityName,
    getDecisionLabel,
    getEffectiveCouncilStatus,
    getMergedBidRecord,
    getProposalEvidenceCounts,
    getProposalFreshness,
    isOrderedProposal,
    isWithdrawnCouncil,
    loadCityBidDetail,
    loadCityCouncilDetail,
    loadCollectionLedger,
    loadJsonStorage,
    loadProductKeywords,
    migrateCheckedArrayForProposal,
    normalizeActivitySortMode,
    normalizeCheckQuestions,
    normalizeDecisionId,
    normalizeText,
    renderBidPortalCopyButton,
    renderBudgetSourcesAndItemsHtml,
    renderBudgetStatusBadge,
    renderConfidenceBadge,
    renderCouncilStatusBadge,
    renderExternalLink,
    renderOfflineSaveUi,
    renderPolicyStatusBadge,
    renderProposalStateBadge,
    renderProposalSummary30Html,
    renderSpecificityBadge,
    renderVerificationNoteDisclosure,
    runWithConcurrency,
    safeHttpUrl,
    saveJsonStorage,
    showToast,
    sortActivityRows,
    sortBidsByOpenDateDesc,
    sortCouncilByDateDesc,
    splitQueryTokens,
    state,
    summarizeActivityRows,
    triggerDownload
  } = APP;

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

  function isSafeHttpsUrl(url) {
    return typeof url === "string" && /^https:\/\/[^\s]+$/i.test(url.trim());
  }

  function buildProductBidIndex() {
    const bidsPayload = state.data && state.data.bids;
    if (!bidsPayload || !Array.isArray(bidsPayload.items)) {
      return { loaded: false, items: [] };
    }
    const items = bidsPayload.items.map(function (b) {
      return {
        normTitle: normalizeText(b && b.title),
        unverified: !!(b && b.verificationStatus === "UNVERIFIED")
      };
    });
    return { loaded: true, items: items };
  }

  function matchProductItemBids(item, bidIndex) {
    if (!bidIndex || !bidIndex.loaded) {
      return { loaded: false, count: 0, hasUnverified: false, representativeKeyword: "" };
    }
    const kws = Array.isArray(item && item.keywords) ? item.keywords : [];
    const matchedIndices = new Set();
    let bestKw = "";
    let bestKwCount = -1;

    for (let k = 0; k < kws.length; k++) {
      const rawKw = kws[k];
      if (typeof rawKw !== "string") continue;
      const nkw = normalizeText(rawKw);
      if (nkw.length < 2) continue;
      let kwHits = 0;
      for (let i = 0; i < bidIndex.items.length; i++) {
        if (bidIndex.items[i].normTitle.indexOf(nkw) !== -1) {
          matchedIndices.add(i);
          kwHits += 1;
        }
      }
      if (kwHits > 0 && kwHits > bestKwCount) {
        bestKwCount = kwHits;
        bestKw = rawKw.trim();
      }
    }

    let hasUnverified = false;
    matchedIndices.forEach(function (idx) {
      if (bidIndex.items[idx] && bidIndex.items[idx].unverified) {
        hasUnverified = true;
      }
    });

    return {
      loaded: true,
      count: matchedIndices.size,
      hasUnverified: hasUnverified,
      representativeKeyword: bestKw
    };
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

    const bidIndex = buildProductBidIndex();
    const bidsUnloadedNoticeHtml = !bidIndex.loaded
      ? '<div class="alert-box mb-8" id="maint-pk-bids-unloaded">' +
          '<p class="muted-text mb-8">入札データが未読込のため、収集範囲内入札実績の逆引き件数を表示できません。</p>' +
          '<button type="button" class="btn btn-secondary" id="btn-maint-pk-load-bids">入札データを読み込む</button>' +
        '</div>'
      : "";

    bodyEl.innerHTML =
      bidsUnloadedNoticeHtml +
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

          let officialUrlHtml = "";
          if (isSafeHttpsUrl(item && item.officialUrl)) {
            officialUrlHtml = '<a class="btn btn-secondary pk-action-btn pk-official-link" href="' + escapeHtml(item.officialUrl.trim()) + '" target="_blank" rel="noopener noreferrer" data-pk-official-link="true">公式ページ</a>';
          } else if (isOfficial) {
            officialUrlHtml = '<span class="badge badge-unknown pk-official-unconfirmed" data-pk-official-unconfirmed="true">公式URL未確認</span>';
          }

          const bidMatch = matchProductItemBids(item, bidIndex);
          let bidActionHtml = "";
          if (!bidMatch.loaded) {
            bidActionHtml = '<span class="pk-bid-status muted-text" data-pk-bid-status="unloaded">入札データ未読込</span>';
          } else if (bidMatch.count > 0) {
            const bidHash = typeof APP.buildHash === "function"
              ? APP.buildHash("bids", { q: bidMatch.representativeKeyword })
              : ("#bids?q=" + encodeURIComponent(bidMatch.representativeKeyword));
            bidActionHtml =
              '<button type="button" class="btn btn-secondary pk-action-btn pk-bid-link" data-nav-hash="' + escapeHtml(bidHash) + '" data-pk-bid-count="' + escapeHtml(String(bidMatch.count)) + '" data-pk-bid-q="' + escapeHtml(bidMatch.representativeKeyword) + '">' +
                '収集範囲内実績 ' + escapeHtml(String(bidMatch.count)) + '件' +
                (bidMatch.hasUnverified ? '<span class="pk-bid-unverified-note">（未照合含む）</span>' : '') +
              '</button>';
          } else {
            bidActionHtml = '<span class="pk-bid-empty muted-text" data-pk-bid-count="0">収集範囲内の実績なし</span>';
          }

          return '<li class="' + itemCls + '" data-pk-id="' + escapeHtml((item && item.id) || "") + '" data-pk-item-priority="' + escapeHtml(prioKey) + '">' +
            '<div class="pk-item-head">' +
              '<span class="pk-item-name">' + escapeHtml((item && item.name) || "業務名未記載") + '</span>' +
              '<div class="badge-row pk-item-badges">' + officialBadge + prioBadge + '</div>' +
            '</div>' +
            '<div class="pk-keywords-row">' + kwHtml + '</div>' +
            '<div class="pk-item-actions">' + officialUrlHtml + bidActionHtml + '</div>' +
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
    const cStat = APP.countCouncilStatuses(councilItems);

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
    const targetHash = APP.buildHash("activity", state.activityFilter);
    APP.replaceCurrentHashState(targetHash);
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
        const stat = APP.countCouncilStatuses(ci.items);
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
    if (state.route.view === "proposals") APP.renderProposals();
    if (state.route.view === "city") APP.renderCityDetail(state.route.cityId);
    if (state.route.view === "home") APP.renderHome();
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

  function buildLoadedProductNameMap() {
    const map = new Map();
    const pk = state.productKeywords;
    if (!pk || pk.status !== "loaded" || !pk.data || !Array.isArray(pk.data.items)) {
      return map;
    }
    pk.data.items.forEach(function (it) {
      if (it && typeof it.id === "string" && it.id.trim() && typeof it.name === "string" && it.name.trim()) {
        map.set(it.id.trim(), it.name.trim());
      }
    });
    return map;
  }

  function renderCheckQuestionGuideHtml(q, productNameMap) {
    const hasTarget = typeof q.targetIssue === "string" && q.targetIssue.trim() !== "";
    const pids = Array.isArray(q.productIds) ? q.productIds : [];
    const hasFollowUp = typeof q.followUp === "string" && q.followUp.trim() !== "";
    if (!hasTarget && !pids.length && !hasFollowUp) return "";
    let body = "";
    if (hasTarget) {
      body += '<div class="cq-guide-row"><span class="cq-guide-label">狙う課題</span>' +
        '<p class="cq-guide-val">' + escapeHtml(q.targetIssue) + '</p></div>';
    }
    if (pids.length) {
      body += '<div class="cq-guide-row"><span class="cq-guide-label">繋がる商材</span>' +
        '<div class="cq-guide-products">' +
        pids.map(function (pid) {
          const resolved = productNameMap.get(pid);
          return '<span class="tag" data-product-id="' + escapeHtml(pid) + '">' + escapeHtml(resolved || pid) + '</span>';
        }).join("") +
        '</div></div>';
    }
    if (hasFollowUp) {
      body += '<div class="cq-guide-row"><span class="cq-guide-label">深掘り分岐</span>' +
        '<p class="cq-guide-val">' + escapeHtml(q.followUp) + '</p></div>';
    }
    return '<details class="disclosure check-question-guide">' +
      '<summary>ヒアリング補足（課題・商材・深掘り）</summary>' +
      '<div class="disclosure-body check-question-guide-body">' + body + '</div>' +
    '</details>';
  }

  function openProposalDetailModal(proposalId, opts) {
    const options = opts || {};
    const wasOpen = state.modal.open;
    const shouldPushHistory = !options.fromStack && (!wasOpen || Boolean(options.pushCurrent));
    if (options.pushCurrent) {
      APP.pushCurrentModalToStack();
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
    const productNameMap = buildLoadedProductNameMap();
    bodyHtml +=
      '<div class="modal-section" id="modal-questions-section" data-proposal-section="questions">' +
        '<h3 class="modal-section-title">ヒアリング確認事項（全' + escapeHtml(String(checkQuestions.length)) + '問・チェック自動保存）</h3>' +
        (checkQuestions.length
          ? '<div id="modal-check-questions">' +
            checkQuestions.map(function (q, idx) {
              const checkedAttr = checkedSet.has(q.id) ? " checked" : "";
              return '<div class="check-question-block" data-q-block-id="' + escapeHtml(q.id) + '">' +
                '<label class="check-question-item">' +
                  '<input type="checkbox" data-q-id="' + escapeHtml(q.id) + '" data-q-idx="' + idx + '"' + checkedAttr + '>' +
                  '<span>' + escapeHtml(q.text) + '</span>' +
                '</label>' +
                renderCheckQuestionGuideHtml(q, productNameMap) +
              '</div>';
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

    APP.openModal(getCityName(p.cityId) + " / 営業仮説", p.title, bodyHtml, footerHtml, {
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
        APP.closeModal();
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
        APP.closeModal();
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


  Object.assign(APP, {
    applyActivityParamsToControls: applyActivityParamsToControls,
    applyProductKeywordsSearch: applyProductKeywordsSearch,
    captureProposalModalDraft: captureProposalModalDraft,
    downloadNotesJson: downloadNotesJson,
    exportNotesMarkdown: exportNotesMarkdown,
    flushPendingMemoAutosave: flushPendingMemoAutosave,
    handleCopilotMdExport: handleCopilotMdExport,
    importNotesJsonFile: importNotesJsonFile,
    loadAllCouncilDetailsAndDiagnose: loadAllCouncilDetailsAndDiagnose,
    openProposalDetailModal: openProposalDetailModal,
    readActivityControlsAndSyncUrl: readActivityControlsAndSyncUrl,
    renderActivity: renderActivity,
    renderMaintenance: renderMaintenance,
    renderMaintenancePatrolSummary: renderMaintenancePatrolSummary,
    renderMaintenanceSpecificity: renderMaintenanceSpecificity,
    renderProductKeywordsSection: renderProductKeywordsSection,
    runSelfDiagnostics: runSelfDiagnostics
  });
})();
