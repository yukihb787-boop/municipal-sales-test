/* Public Eye — Copilot Brief Markdown Export (pure functions, no DOM/storage).
   Reads shared labels & rules from window.APP_META (generated from config/app-meta.json). */
(function (global) {
  "use strict";

  function mdSingleLine(val, fallback) {
    const fb = fallback !== undefined ? fallback : "未記載";
    if (val === null || val === undefined) return fb;
    const text = String(val).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    return text || fb;
  }

  function mdEncodeUrl(safeHttpUrl, url) {
    const safe = safeHttpUrl(url);
    if (!safe) return "";
    return safe
      .replace(/ /g, "%20")
      .replace(/\t/g, "%09")
      .replace(/[\r\n]/g, "")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29");
  }

  function mdLink(safeHttpUrl, url, label) {
    const encoded = mdEncodeUrl(safeHttpUrl, url);
    if (!encoded) return "出典URL未確認";
    const text = mdSingleLine(label || url, url).replace(/\[/g, "［").replace(/\]/g, "］");
    return "[" + text + "](" + encoded + ")";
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

  function buildCopilotBriefMarkdown(targetCityId, generatedAtStr, ctx, opts) {
    const options = opts && typeof opts === "object" ? opts : {};
    const targetRegion = options.region ? String(options.region).trim() : "";
    const digestMode = Boolean(options.digest);
    const meta = ctx.meta || global.APP_META;
    const data = ctx.data || {};
    const cityOrder = ctx.cityOrder || meta.cities;
    const cityIdSet = ctx.cityIdSet || new Set(cityOrder.map(function (c) { return c.cityId; }));
    const getCityName = ctx.getCityName;
    const safeHttpUrl = ctx.safeHttpUrl;
    const classifyUrlSpecificity = ctx.classifyUrlSpecificity;
    const isOrderedProposal = ctx.isOrderedProposal;
    const getEffectiveCouncilStatus = ctx.getEffectiveCouncilStatus;
    const getLoadedCouncilDetailById = ctx.getLoadedCouncilDetailById;
    const getMergedBidRecord = ctx.getMergedBidRecord || function (b) { return b; };
    const findPlanSourceForRef = ctx.findPlanSourceForRef;
    const buildPdfPageUrl = ctx.buildPdfPageUrl;
    const formatPdfPageBadgeText = ctx.formatPdfPageBadgeText;
    const normalizeCheckQuestions = ctx.normalizeCheckQuestions;
    const formatBidAmount = ctx.formatBidAmount;
    const formatAmountBasis = ctx.formatAmountBasis;
    const formatContractStatus = ctx.formatContractStatus;
    const formatExceptionStatus = ctx.formatExceptionStatus;
    const formatProgressDisplay = ctx.formatProgressDisplay;
    const formatSessionKey = ctx.formatSessionKey;
    const sortCouncilByDateDesc = ctx.sortCouncilByDateDesc;
    const sortBidsByOpenDateDesc = ctx.sortBidsByOpenDateDesc;

    const policyStatusMeta = meta.policyStatusMeta || {};
    const budgetStatusMeta = meta.budgetStatusMeta || {};
    const specificityMeta = meta.specificityMeta || {};
    const councilStatusMeta = meta.councilStatusMeta || {};
    const blockedBidStatusSet = new Set(meta.blockedBidVerificationStatuses || []);

    function link(url, label) {
      return mdLink(safeHttpUrl, url, label);
    }

    function specLabel(url, layer, item) {
      const code = classifyUrlSpecificity(url, layer, item);
      return (specificityMeta[code] && specificityMeta[code].label) || "URLなし";
    }

    function extraBidSourcesLine(bid, indent) {
      const mainUrl = safeHttpUrl(bid && bid.officialUrl);
      const srcs = Array.isArray(bid && bid.sources) ? bid.sources : [];
      const seen = new Set(mainUrl ? [mainUrl] : []);
      const parts = [];
      srcs.forEach(function (s) {
        if (!s || typeof s !== "object") return;
        const u = safeHttpUrl(s.url);
        if (!u || seen.has(u)) return;
        seen.add(u);
        const sSpec = (s.specificity === "direct" || s.specificity === "list" || s.specificity === "portal")
          ? ((specificityMeta[s.specificity] && specificityMeta[s.specificity].label) || "URLなし")
          : specLabel(u, "bids", { sources: [s] });
        parts.push(link(u, s.label || s.title || u) + "（" + sSpec + "）");
      });
      if (!parts.length) return "";
      return indent + "- 関連出典: " + parts.join(" / ");
    }

    function councilStatusLabel(status) {
      const entry = councilStatusMeta[status];
      return (entry && (entry.mdLabel || entry.label)) || status;
    }

    function isFlaggedBid(b) {
      if (!b || typeof b !== "object") return true;
      if (b.deletionRecommended === true) return true;
      if (blockedBidStatusSet.has(b.verificationStatus)) return true;
      if (b.dataQualityFlag) return true;
      return false;
    }

    function councilCounts(items) {
      const out = { total: items.length, confirmed: 0, provisional: 0, unknown: 0, withdrawn: 0 };
      items.forEach(function (it) {
        const eff = getEffectiveCouncilStatus(it);
        if (Object.prototype.hasOwnProperty.call(out, eff)) out[eff] += 1;
        else out.unknown += 1;
      });
      return out;
    }

    function renderPlanBudgetBlock(cityId, cityName, planObj, budgetObj) {
      const lines = ["### 自治体基礎情報・計画・予算【事実】", ""];
      if (planObj) {
        if (safeHttpUrl(planObj.officialUrl)) {
          lines.push("- 自治体公式: " + link(planObj.officialUrl, cityName + "公式サイト"));
        }
        const cp = planObj.comprehensivePlan;
        if (cp && typeof cp === "object") {
          const links = [];
          if (safeHttpUrl(cp.url)) links.push(link(cp.url, "公式ページ") + "（" + specLabel(cp.url, "plans") + "）");
          if (safeHttpUrl(cp.pdfUrl) && cp.pdfUrl !== cp.url) links.push(link(cp.pdfUrl, "公式PDF") + "（" + specLabel(cp.pdfUrl, "plans") + "）");
          lines.push("- 総合計画: " + mdSingleLine(cp.title) + (links.length ? " — " + links.join(" / ") : ""));
        }
        const dx = planObj.dxPlan;
        if (dx && typeof dx === "object") {
          const links = [];
          if (safeHttpUrl(dx.url)) links.push(link(dx.url, "公式ページ") + "（" + specLabel(dx.url, "plans") + "）");
          if (safeHttpUrl(dx.pdfUrl) && dx.pdfUrl !== dx.url) links.push(link(dx.pdfUrl, "公式PDF") + "（" + specLabel(dx.pdfUrl, "plans") + "）");
          lines.push("- DX推進計画: " + mdSingleLine(dx.title) + (links.length ? " — " + links.join(" / ") : ""));
        }
        const mpp = planObj.masterPlanPeriods;
        if (mpp && typeof mpp === "object") {
          const links = [];
          if (safeHttpUrl(mpp.url)) links.push(link(mpp.url, "公式ページ"));
          if (safeHttpUrl(mpp.pdfUrl) && mpp.pdfUrl !== mpp.url) links.push(link(mpp.pdfUrl, "公式PDF"));
          lines.push(
            "- 都市計画マスタープラン期間: 目標年次 " + mdSingleLine(mpp.targetYear, "未確認") +
            " / 改定作業 " + mdSingleLine(mpp.revisionWorkPeriod, "未確認") +
            (links.length ? " — " + links.join(" / ") : "")
          );
        }
        const mp = planObj.mayorPolicy;
        if (mp && typeof mp === "object") {
          const stLabel = (policyStatusMeta[mp.status] && policyStatusMeta[mp.status].label) || ("施政方針: " + (mp.status || "未確認"));
          const links = [];
          if (safeHttpUrl(mp.url)) links.push(link(mp.url, "公式ページ（リンクのみ）") + "（" + specLabel(mp.url, "plans") + "）");
          if (safeHttpUrl(mp.pdfUrl) && mp.pdfUrl !== mp.url) links.push(link(mp.pdfUrl, "公式PDF（リンクのみ）") + "（" + specLabel(mp.pdfUrl, "plans") + "）");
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
        const bst = (budgetStatusMeta[budgetObj.status] && budgetStatusMeta[budgetObj.status].label) || ("予算: " + (budgetObj.status || "未確認"));
        const bLink = safeHttpUrl(budgetObj.officialUrl)
          ? " — " + link(budgetObj.officialUrl, "公式予算ページ") + "（" + specLabel(budgetObj.officialUrl, "budgets", budgetObj) + "）"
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
            return link(s.url, s.title || s.label || s.url);
          }).join(" / "));
        }
        const archives = (Array.isArray(budgetObj.archives) ? budgetObj.archives : []).filter(function (a) {
          return a && typeof a === "object";
        });
        archives.forEach(function (arch) {
          const aFy = mdSingleLine(arch.fiscalYear, "過年度");
          const aSt = (budgetStatusMeta[arch.status] && budgetStatusMeta[arch.status].label) || ("予算: " + (arch.status || "未確認"));
          const aTitle = mdSingleLine(arch.title, "予算概要未記載");
          const aAmt = mdSingleLine(arch.amount, "未確認");
          const aLink = safeHttpUrl(arch.officialUrl)
            ? " — " + link(arch.officialUrl, "FY" + aFy + "公式予算ページ") + "（" + specLabel(arch.officialUrl, "budgets", arch) + "）"
            : "";
          lines.push("  - 過年度予算アーカイブ（FY" + aFy + "・" + aSt + "）: " + aTitle + " / 金額記載: " + aAmt + aLink);
        });
      } else {
        lines.push("- 予算情報: 未収録");
      }

      lines.push("");
      return lines;
    }

    function resolveBidRef(ref, cityId) {
      if (typeof ref !== "string" || !ref.trim()) return null;
      const key = ref.trim();
      if (bidByRecordKey.has(key)) return bidByRecordKey.get(key);
      const list = bidByCnoList.get(key) || [];
      if (list.length === 1) return list[0];
      if (list.length > 1 && cityId) {
        const hits = list.filter(function (b) { return b.cityId === cityId; });
        if (hits.length === 1) return hits[0];
      }
      return null;
    }

    function formatChannelLabel(ch) {
      const labels = meta.bidChannelLabels || {};
      return (ch && Object.prototype.hasOwnProperty.call(labels, ch)) ? labels[ch] : (ch || "");
    }

    function renderProposalBlock(prop, planObj, budgetObj, councilIdxById) {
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

      const questions = normalizeCheckQuestions(prop);
      lines.push("- **確認質問（ヒアリング項目）**:");
      if (questions.length) {
        questions.forEach(function (q, idx) {
          lines.push("  " + (idx + 1) + ". " + mdSingleLine(q.text));
          if (q.targetIssue) {
            lines.push("     - 狙う課題: " + mdSingleLine(q.targetIssue));
          }
          if (Array.isArray(q.productIds) && q.productIds.length) {
            lines.push("     - 繋がる商材ID: " + q.productIds.join(", "));
          }
          if (q.followUp) {
            lines.push("     - 深掘り分岐: " + mdSingleLine(q.followUp));
          }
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
        lines.push("- **代表公式出典**: " + link(prop.officialUrl, "公式出典") + "（" + specLabel(prop.officialUrl, "proposals") + "）");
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
          const kLabel = (meta.planKeyLabels && meta.planKeyLabels[pkey]) || pkey;
          const pageUrl = safeHttpUrl(sec.url);
          const rawPdfUrl = safeHttpUrl((src && src.pdfUrl) || sec.pdfUrl);
          const hasPinned = !isMayor && Boolean(src && typeof src.pdfPage === "number" && Number.isInteger(src.pdfPage) && src.pdfPage >= 1);

          const linkParts = [];
          if (hasPinned && rawPdfUrl) {
            const pinnedUrl = buildPdfPageUrl(rawPdfUrl, src.pdfPage);
            const pgText = formatPdfPageBadgeText(src);
            linkParts.push(link(pinnedUrl, pgText) + "（" + specLabel(pinnedUrl, "plans") + "）");
          } else if (rawPdfUrl && rawPdfUrl !== pageUrl) {
            const pdfLbl = isMayor ? "公式PDF（リンクのみ）" : "公式PDF（ページ未特定）";
            linkParts.push(link(rawPdfUrl, pdfLbl) + "（" + specLabel(rawPdfUrl, "plans") + "）");
          }
          if (pageUrl) {
            const pageLbl = isMayor ? (sec.officialTitle || "施政方針ページ") : (kLabel + "公式ページ");
            linkParts.push(link(pageUrl, pageLbl) + "（" + specLabel(pageUrl, "plans") + "）");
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
          const bst = (budgetStatusMeta[budgetObj.status] && budgetStatusMeta[budgetObj.status].label) || String(budgetObj.status || "未確認");
          const bLink = safeHttpUrl(budgetObj.officialUrl)
            ? " — " + link(budgetObj.officialUrl, "公式予算資料") + "（" + specLabel(budgetObj.officialUrl, "budgets", budgetObj) + "）"
            : "";
          lines.push(
            "  - " + bst + "｜" + mdSingleLine(budgetObj.title) +
            "（金額記載: " + mdSingleLine(budgetObj.amount, "未確認") + "）" + bLink
          );
          const linkedEntries = [];
          (Array.isArray(budgetObj.items) ? budgetObj.items : []).forEach(function (it) {
            if (it && Array.isArray(it.proposalIds) && it.proposalIds.indexOf(pid) !== -1) {
              linkedEntries.push({ fy: "", item: it });
            }
          });
          (Array.isArray(budgetObj.archives) ? budgetObj.archives : []).forEach(function (arch) {
            if (!arch || typeof arch !== "object") return;
            const aFy = arch.fiscalYear || "過年度";
            (Array.isArray(arch.items) ? arch.items : []).forEach(function (it) {
              if (it && Array.isArray(it.proposalIds) && it.proposalIds.indexOf(pid) !== -1) {
                linkedEntries.push({ fy: aFy, item: it });
              }
            });
          });
          linkedEntries.forEach(function (entry) {
            const it = entry.item;
            const srcUrl = safeHttpUrl(it.sourceUrl);
            const pg = it.pdfPage;
            let itemLink = "出典URL未確認";
            if (srcUrl && typeof pg === "number" && Number.isInteger(pg) && pg >= 1) {
              itemLink = link(buildPdfPageUrl(srcUrl, pg), "原典PDF p." + pg);
            } else if (srcUrl) {
              itemLink = link(srcUrl, "原典資料");
            }
            const fyPrefix = entry.fy ? ("［FY" + entry.fy + "アーカイブ］") : "";
            lines.push(
              "    - 事業明細" + fyPrefix + ": " + mdSingleLine(it.name) + "｜" + mdSingleLine(it.amount, "金額未確認") + " — " + itemLink
            );
          });
        });
      }

      // Bids
      lines.push("- **入札原典（" + bidRefs.length + "件）**:");
      if (!bidRefs.length) {
        lines.push("  - 紐付けなし");
      } else {
        bidRefs.forEach(function (bref) {
          const bid = resolveBidRef(bref, prop.cityId);
          if (!bid) {
            lines.push("  - 参照先未確認: `" + bref + "`");
            return;
          }
          const spec = classifyUrlSpecificity(bid.officialUrl, "bids", bid);
          const specLbl = (specificityMeta[spec] && specificityMeta[spec].label) || "URLなし";
          const portalNote = spec === "portal" ? (" ※ポータルトップのため管理番号 `" + bid.controlNo + "` で検索") : "";
          const verPrefix = bid.verificationStatus === "UNVERIFIED" ? "[原票未照合] " : "";
          lines.push(
            "  - " + verPrefix + "管理番号 `" + bid.controlNo + "`｜開札日: " + mdSingleLine(bid.openDate, "未確認") +
            "｜区分: " + mdSingleLine(bid.category, "未確認") +
            "｜案件名: " + mdSingleLine(bid.title) +
            "｜落札者: " + mdSingleLine(bid.winner, "未確認") +
            "｜金額: " + formatBidAmount(bid.amount) + "（" + formatAmountBasis(bid.amountBasis) + "／" + mdSingleLine(bid.priceBasis, "税・価格区分未確認") + "）" +
            "｜契約: " + formatContractStatus(bid.contractStatus) +
            " — " + link(bid.officialUrl, "入札出典") + "（" + specLbl + "）" + portalNote
          );
          const extraSrc = extraBidSourcesLine(bid, "    ");
          if (extraSrc) lines.push(extraSrc);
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
          const stLbl = councilStatusLabel(eff);
          const answerer = mdSingleLine(detail && detail.answererRole, "未確認");
          const prog = formatProgressDisplay(rec.progressBucket, rec.progress);
          const srcUrl = detail && detail.officialUrl;
          let srcTitle = detail && detail.sourceTitle;
          if (!srcTitle && detail && Array.isArray(detail.sources) && detail.sources.length > 0) {
            srcTitle = detail.sources[0].label;
          }
          const srcPart = srcUrl
            ? (link(srcUrl, srcTitle || "議会出典") + "（" + specLabel(srcUrl, "council", detail) + "）")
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

    function renderCityCouncilSummary(cityId, cityCouncilItems) {
      const counts = councilCounts(cityCouncilItems);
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
      lines.push("- ※ 会議録未公表等の会期は答弁未確認を含みます。「検討」は実施決定を意味しません。");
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
            ? (link(srcUrl, srcTitle || "議会出典") + "（" + specLabel(srcUrl, "council", detail) + "）")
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

    function renderCityBidSummary(cityBids, cityExceptions, cityDeleted) {
      const validBids = sortBidsByOpenDateDesc(cityBids.filter(function (b) { return !isFlaggedBid(b); }));
      const verifiedCount = validBids.filter(function (b) {
        return b.verificationStatus === "VERIFIED" || b.verificationStatus === "VERIFIED_CORRECTED";
      }).length;
      const unverifiedCount = validBids.filter(function (b) {
        return b.verificationStatus === "UNVERIFIED";
      }).length;
      const lines = [
        "### 直近の入札動向サマリ【事実】",
        "",
        "- **収録件数**: " + validBids.length + "件（原票照合済 " + verifiedCount + "件 / 原票未照合 " + unverifiedCount + "件・金額は原典記載値のまま・税区分/単位の合算換算なし・0件でも発注なしの証明ではありません）",
        ""
      ];
      const top5 = validBids.slice(0, 5);
      if (!top5.length) {
        lines.push("公開入札記録はありません（未公表・取得対象外の可能性があります）。");
      } else {
        lines.push("**直近の公開入札結果（開札日降順・最新" + top5.length + "件）**:");
        lines.push("");
        top5.forEach(function (b) {
          const spec = classifyUrlSpecificity(b.officialUrl, "bids", b);
          const specLbl = (specificityMeta[spec] && specificityMeta[spec].label) || "URLなし";
          const portalNote = spec === "portal" ? (" ※管理番号 `" + b.controlNo + "` で検索") : "";
          const verPrefix = b.verificationStatus === "UNVERIFIED" ? "[原票未照合] " : "";
          lines.push(
            "- " + verPrefix + mdSingleLine(b.openDate, "開札日未確認") + "｜管理番号 `" + b.controlNo + "`" +
            "｜" + mdSingleLine(b.category, "区分未確認") + "｜" + mdSingleLine(b.title) +
            "｜落札者: " + mdSingleLine(b.winner, "未確認") +
            "｜金額: " + formatBidAmount(b.amount) + "（" + formatAmountBasis(b.amountBasis) + "／" + mdSingleLine(b.priceBasis, "区分未確認") + "）" +
            "｜" + formatContractStatus(b.contractStatus) +
            " — " + link(b.officialUrl, "入札出典") + "（" + specLbl + "）" + portalNote
          );
          const extraSrc = extraBidSourcesLine(b, "  ");
          if (extraSrc) lines.push(extraSrc);
        });
      }
      if (cityExceptions.length > 0) {
        lines.push("");
        lines.push("**取得例外・未確認区分（" + cityExceptions.length + "件）**:");
        lines.push("");
        cityExceptions.forEach(function (ex) {
          const metaParts = ["状態: " + formatExceptionStatus(ex.status)];
          if (ex.channel) metaParts.push("系統: " + formatChannelLabel(ex.channel));
          if (ex.periodStart && ex.periodEnd) metaParts.push("期間: " + ex.periodStart + "〜" + ex.periodEnd);
          if (ex.checkedAt) metaParts.push("確認日: " + ex.checkedAt);
          lines.push(
            "- [" + mdSingleLine(ex.category, "区分不明") + "] " + mdSingleLine(ex.reason) +
            "（" + metaParts.join("／") + "）"
          );
        });
      }
      const deletedList = Array.isArray(cityDeleted) ? cityDeleted : [];
      if (deletedList.length > 0) {
        lines.push("");
        lines.push("**削除履歴（" + deletedList.length + "件）**:");
        lines.push("");
        deletedList.forEach(function (dr) {
          lines.push(
            "- [" + mdSingleLine(dr.category, "区分不明") + "] " + mdSingleLine(dr.title, dr.recordKey || "名称未記載") +
            "（" + formatExceptionStatus(dr.status || "DELETED") +
            (dr.deletedAt ? "／削除日: " + dr.deletedAt : "") + "）— " + mdSingleLine(dr.reason)
          );
        });
      }
      lines.push("");
      return lines;
    }

    const selectedCity = targetCityId && cityIdSet.has(targetCityId) ? targetCityId : "";
    let targetCities;
    if (selectedCity) {
      targetCities = [{ cityId: selectedCity, name: getCityName(selectedCity) }];
    } else if (targetRegion) {
      targetCities = cityOrder.filter(function (c) { return c.region === targetRegion; });
      if (!targetCities.length) {
        throw new Error("Unknown region: " + targetRegion);
      }
    } else {
      targetCities = cityOrder.slice();
    }
    const targetIdSet = new Set(targetCities.map(function (c) { return c.cityId; }));

    const manifest = data.manifest || {};
    const mLayers = manifest.layers || {};
    const plansItems = (data.plans && data.plans.items) || [];
    const budgetsItems = (data.budgets && data.budgets.items) || [];
    const bidsAll = ((data.bids && data.bids.items) || []).map(function (b) {
      return b ? (getMergedBidRecord(b) || b) : b;
    });
    const bidsExceptions = (data.bids && data.bids.exceptions) || [];
    const bidsDeleted = (data.bids && data.bids.deletedRecords) || [];
    const proposalsAll = (data.proposals && data.proposals.items) || [];
    const councilAll = (data.councilIndex && data.councilIndex.items) || [];

    const planByCity = new Map(plansItems.map(function (p) { return [p.cityId, p]; }));
    const budgetByCity = new Map(budgetsItems.map(function (b) { return [b.cityId, b]; }));
    const bidByRecordKey = new Map();
    const bidByCnoList = new Map();
    bidsAll.forEach(function (b) {
      if (!b) return;
      if (b.recordKey) bidByRecordKey.set(b.recordKey, b);
      if (b.controlNo) {
        if (!bidByCnoList.has(b.controlNo)) bidByCnoList.set(b.controlNo, []);
        bidByCnoList.get(b.controlNo).push(b);
      }
    });
    const councilIdxById = new Map(councilAll.map(function (c) { return [c.id, c]; }));

    const targetProposalsAll = proposalsAll.filter(function (p) { return targetIdSet.has(p.cityId); });
    const targetProposals = digestMode
      ? targetProposalsAll.filter(function (p) { return !isOrderedProposal(p) && p.aiState === "urgent"; })
      : targetProposalsAll;
    const targetBids = bidsAll.filter(function (b) { return targetIdSet.has(b.cityId) && !isFlaggedBid(b); });
    const targetBidsVerified = targetBids.filter(function (b) {
      return b.verificationStatus === "VERIFIED" || b.verificationStatus === "VERIFIED_CORRECTED";
    }).length;
    const targetBidsUnverified = targetBids.filter(function (b) {
      return b.verificationStatus === "UNVERIFIED";
    }).length;
    const targetCouncils = councilAll.filter(function (c) { return targetIdSet.has(c.cityId); });
    const cStats = councilCounts(targetCouncils);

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
      : (targetRegion
        ? ("エリア: " + targetRegion + "（" + targetCities.length + "自治体・" + targetProposals.length + "仮説" + (digestMode ? "・急ぎダイジェスト" : "") + "）")
        : (digestMode
          ? ("急ぎ仮説ダイジェスト（" + targetCities.length + "自治体・急ぎ" + targetProposals.length + "仮説）")
          : ("全自治体（" + targetCities.length + "自治体・全" + targetProposals.length + "仮説）")));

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
      "- 公開入札記録: " + targetBids.length + "件（うち原票照合済 " + targetBidsVerified + "件 / 原票未照合 " + targetBidsUnverified + "件・実在未確認フラグ除外）",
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
      const cc = councilCounts(targetCouncils.filter(function (x) { return x.cityId === c.cityId; }));
      const pl = planByCity.get(c.cityId) || {};
      const mpRaw = (pl.mayorPolicy && pl.mayorPolicy.status) || "";
      const mpSt = ((policyStatusMeta[mpRaw] && policyStatusMeta[mpRaw].label) || "施政方針: 未確認").replace("施政方針: ", "");
      const bu = budgetByCity.get(c.cityId) || {};
      const buSt = ((budgetStatusMeta[bu.status] && budgetStatusMeta[bu.status].label) || "予算: 未確認").replace("予算: ", "");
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
      lines = lines.concat(renderPlanBudgetBlock(c.cityId, c.name, planObj, budgetObj));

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
          lines = lines.concat(renderProposalBlock(p, planObj, budgetObj, councilIdxById));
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
          lines = lines.concat(renderProposalBlock(p, planObj, budgetObj, councilIdxById));
        });
      }

      if (!digestMode) {
        const cityCouncils = targetCouncils.filter(function (x) { return x.cityId === c.cityId; });
        lines = lines.concat(renderCityCouncilSummary(c.cityId, cityCouncils));

        const cityBids = bidsAll.filter(function (b) { return b.cityId === c.cityId; });
        const cityEx = bidsExceptions.filter(function (ex) { return ex.cityId === c.cityId; });
        const cityDel = bidsDeleted.filter(function (dr) { return dr.cityId === c.cityId; });
        lines = lines.concat(renderCityBidSummary(cityBids, cityEx, cityDel));
      }
    });

    return lines.join("\n").replace(/\n+$/, "") + "\n";
  }

  global.PublicEyeExport = {
    buildCopilotBriefMarkdown: buildCopilotBriefMarkdown,
    mdFormatLocalTimestamp: mdFormatLocalTimestamp,
    mdFormatFileDate: mdFormatFileDate
  };
})(typeof window !== "undefined" ? window : globalThis);
