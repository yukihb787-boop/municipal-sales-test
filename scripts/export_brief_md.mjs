#!/usr/bin/env node
/* Export public municipal brief data as Markdown for internal Copilot matching.
   Single source of truth: executes assets/app-export.js (buildCopilotBriefMarkdown)
   with shared pure helpers from assets/app-shared.js and metadata from assets/app-meta.js.

   Reads only public repository data under `data/` (manifest, plans, budgets,
   bids index + per-city details, proposals, council index + per-city details).
   Never reads or outputs `internalNote`, browser localStorage visit notes,
   or internal edit history tokens.

   Usage:
     node scripts/export_brief_md.mjs --check
     node scripts/export_brief_md.mjs --city ageo -o out/ageo_brief.md
*/
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..");

const MD_LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;

function printHelp() {
  console.log(
    [
      "Usage: node scripts/export_brief_md.mjs [options]",
      "",
      "Options:",
      "  --root <dir>           Repository root directory (default: repo root)",
      "  --city <cityId|all>    Target cityId (e.g. ageo) or 'all' (default: all)",
      "  --region <region>      Filter municipalities by region defined in config/app-meta.json",
      "  --digest               Export urgent-proposal digest only",
      "  -o, --output <path>    Output Markdown file path (default: stdout)",
      "  --generated-at <str>   Override generated-at timestamp string",
      "  --check                Validate generated Markdown",
      "  -h, --help             Show this help message"
    ].join("\n")
  );
}

function parseArgs(argv) {
  const args = {
    root: DEFAULT_ROOT,
    city: "all",
    region: "",
    digest: false,
    output: "",
    generatedAt: "",
    check: false,
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "-h" || tok === "--help") {
      args.help = true;
    } else if (tok === "--digest") {
      args.digest = true;
    } else if (tok === "--check") {
      args.check = true;
    } else if (tok === "--root" || tok.startsWith("--root=")) {
      args.root = tok.includes("=") ? tok.slice("--root=".length) : argv[++i];
    } else if (tok === "--city" || tok.startsWith("--city=")) {
      args.city = tok.includes("=") ? tok.slice("--city=".length) : argv[++i];
    } else if (tok === "--region" || tok.startsWith("--region=")) {
      args.region = tok.includes("=") ? tok.slice("--region=".length) : argv[++i];
    } else if (tok === "-o" || tok === "--output" || tok.startsWith("--output=")) {
      args.output = tok.includes("=") ? tok.slice("--output=".length) : argv[++i];
    } else if (tok === "--generated-at" || tok.startsWith("--generated-at=")) {
      args.generatedAt = tok.includes("=") ? tok.slice("--generated-at=".length) : argv[++i];
    } else {
      throw new Error(`Unknown argument: ${tok}`);
    }
  }
  return args;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return readJson(filePath);
}

function atomicWriteText(outPath, text) {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp_${path.basename(resolved)}_${process.pid}_${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, text, "utf8");
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {
      // ignore cleanup error
    }
    throw err;
  }
}

function loadAppModules(repoRoot) {
  const sandbox = {
    URL,
    URLSearchParams,
    console
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const rootMetaJs = path.join(repoRoot, "assets", "app-meta.js");
  const rootMetaJson = path.join(repoRoot, "config", "app-meta.json");
  const defaultMetaJs = path.join(DEFAULT_ROOT, "assets", "app-meta.js");

  if (fs.existsSync(rootMetaJs)) {
    vm.runInNewContext(fs.readFileSync(rootMetaJs, "utf8"), sandbox, { filename: rootMetaJs });
  } else if (fs.existsSync(rootMetaJson)) {
    sandbox.APP_META = readJson(rootMetaJson);
  } else {
    vm.runInNewContext(fs.readFileSync(defaultMetaJs, "utf8"), sandbox, { filename: defaultMetaJs });
  }

  const sharedPath = fs.existsSync(path.join(repoRoot, "assets", "app-shared.js"))
    ? path.join(repoRoot, "assets", "app-shared.js")
    : path.join(DEFAULT_ROOT, "assets", "app-shared.js");
  const exportPath = fs.existsSync(path.join(repoRoot, "assets", "app-export.js"))
    ? path.join(repoRoot, "assets", "app-export.js")
    : path.join(DEFAULT_ROOT, "assets", "app-export.js");

  vm.runInNewContext(fs.readFileSync(sharedPath, "utf8"), sandbox, { filename: sharedPath });
  vm.runInNewContext(fs.readFileSync(exportPath, "utf8"), sandbox, { filename: exportPath });

  return {
    meta: sandbox.APP_META,
    shared: sandbox.PublicEyeShared,
    exporter: sandbox.PublicEyeExport
  };
}

function loadRepoData(repoRoot, meta, shared, targetCityIds) {
  const dataDir = path.join(repoRoot, "data");
  const manifest = readJson(path.join(dataDir, "manifest.json"));
  const plans = readJson(path.join(dataDir, "plans.json"));
  const budgets = readJson(path.join(dataDir, "budgets.json"));
  const proposals = readJson(path.join(dataDir, "proposals.json"));
  const councilIndex = readJson(path.join(dataDir, "council", "index.json"));

  const bidsIndexPath = path.join(dataDir, "bids", "index.json");
  const legacyBidsPath = path.join(dataDir, "bids.json");
  const bids = fs.existsSync(bidsIndexPath) ? readJson(bidsIndexPath) : readJson(legacyBidsPath);

  // Load per-city bid details (same expansion & merge semantics as browser app.js)
  const bidDetails = {};
  for (const cid of targetCityIds) {
    const detPath = path.join(dataDir, "bids", `${cid}.json`);
    const raw = readJsonIfExists(detPath);
    if (!raw) continue;
    const templates = raw && raw.templates ? raw.templates : null;
    const mapByRecordKey = new Map();
    const mapByControlNo = new Map();
    for (const rawIt of raw.items || []) {
      if (!rawIt || typeof rawIt !== "object") continue;
      const expanded = shared.expandBidDetailItem(rawIt, templates);
      if (expanded.recordKey) mapByRecordKey.set(expanded.recordKey, expanded);
      if (expanded.controlNo) mapByControlNo.set(expanded.controlNo, expanded);
    }
    bidDetails[cid] = {
      status: "loaded",
      data: raw,
      mapByRecordKey,
      mapByControlNo
    };
  }

  // Load per-city council details (same merge semantics as browser app.js)
  const councilIndexById = new Map((councilIndex.items || []).map((it) => [it.id, it]));
  const councilDetails = {};
  for (const cid of targetCityIds) {
    const detPath = path.join(dataDir, "council", `${cid}.json`);
    const raw = readJsonIfExists(detPath);
    if (!raw) continue;
    const map = new Map();
    const mergedItems = [];
    for (const rawIt of raw.items || []) {
      const base = councilIndexById.get(rawIt.id);
      const merged = base ? Object.assign({}, base, rawIt) : rawIt;
      map.set(merged.id, merged);
      mergedItems.push(merged);
    }
    councilDetails[cid] = {
      status: "loaded",
      data: Object.assign({}, raw, { items: mergedItems }),
      map
    };
  }

  return {
    data: {
      manifest,
      plans,
      budgets,
      bids,
      proposals,
      councilIndex
    },
    bidDetails,
    councilDetails
  };
}

function buildExportContext(meta, shared, loaded) {
  const cityOrder = meta.cities || [];
  const cityIdSet = new Set(cityOrder.map((c) => c.cityId));
  const cityNameMap = new Map(cityOrder.map((c) => [c.cityId, c.name]));

  function getCityName(cityId) {
    if (!cityId) return "自治体不明";
    return cityNameMap.get(cityId) || cityId;
  }

  function getLoadedCouncilDetailById(councilId, cityId) {
    if (cityId && loaded.councilDetails[cityId] && loaded.councilDetails[cityId].status === "loaded") {
      return loaded.councilDetails[cityId].map.get(councilId) || null;
    }
    for (const key of Object.keys(loaded.councilDetails)) {
      const entry = loaded.councilDetails[key];
      if (entry && entry.status === "loaded" && entry.map.has(councilId)) {
        return entry.map.get(councilId);
      }
    }
    return null;
  }

  function getMergedBidRecord(baseBid) {
    if (!baseBid || typeof baseBid !== "object") return baseBid;
    const entry = loaded.bidDetails[baseBid.cityId];
    if (!entry || entry.status !== "loaded") return baseBid;
    const det =
      (baseBid.recordKey && entry.mapByRecordKey.get(baseBid.recordKey)) ||
      (baseBid.controlNo && entry.mapByControlNo.get(baseBid.controlNo)) ||
      null;
    if (!det) return baseBid;
    return Object.assign({}, baseBid, det);
  }

  function classifyUrlSpecificity(url, layer, item) {
    return shared.classifyUrlSpecificity(url, layer, item, {
      meta,
      budgetItems: (loaded.data.budgets && Array.isArray(loaded.data.budgets.items))
        ? loaded.data.budgets.items
        : [],
      bidItems: (loaded.data.bids && Array.isArray(loaded.data.bids.items))
        ? loaded.data.bids.items
        : [],
      councilDetails: loaded.councilDetails
    });
  }

  return {
    meta,
    data: loaded.data,
    cityOrder,
    cityIdSet,
    getCityName,
    safeHttpUrl: shared.safeHttpUrl,
    classifyUrlSpecificity,
    isOrderedProposal: shared.isOrderedProposal,
    getEffectiveCouncilStatus: shared.getEffectiveCouncilStatus,
    getLoadedCouncilDetailById,
    getMergedBidRecord,
    findPlanSourceForRef: shared.findPlanSourceForRef,
    buildPdfPageUrl: shared.buildPdfPageUrl,
    formatPdfPageBadgeText: shared.formatPdfPageBadgeText,
    normalizeCheckQuestions: shared.normalizeCheckQuestions,
    formatBidAmount: shared.formatBidAmount,
    formatAmountBasis: (b) => shared.formatAmountBasis(b, meta),
    formatContractStatus: (s) => shared.formatContractStatus(s, meta),
    formatExceptionStatus: (s) => shared.formatExceptionStatus(s, meta),
    formatProgressDisplay: shared.formatProgressDisplay,
    formatSessionKey: shared.formatSessionKey,
    sortCouncilByDateDesc: shared.sortCouncilByDateDesc,
    sortBidsByOpenDateDesc: shared.sortBidsByOpenDateDesc
  };
}

function checkBriefMarkdown(mdText, data, meta, shared, targetCityIds, digestMode) {
  const errors = [];
  const targetIdSet = new Set(targetCityIds);
  const cityNameMap = new Map((meta.cities || []).map((c) => [c.cityId, c.name]));

  const allProposals = ((data.proposals && data.proposals.items) || []).filter((p) => targetIdSet.has(p.cityId));
  const proposals = digestMode
    ? allProposals.filter((p) => !shared.isOrderedProposal(p) && p.aiState === "urgent")
    : allProposals;

  // 1. Header metadata & usage
  for (const required of ["生成日時", "データ基準日", "使い方", "社内Copilot", "商材情報", "公開情報のみ"]) {
    if (!mdText.includes(required)) {
      errors.push(`missing required header/usage marker: ${required}`);
    }
  }

  // 2. All expected proposals present
  for (const p of proposals) {
    if (!mdText.includes(`\`${p.id}\``)) {
      errors.push(`missing proposal id: ${p.id}`);
    }
  }

  // 3. Fact/inference separation count matches proposals
  const infCnt = (mdText.match(/###### 【推測・仮説（公開情報からの整理）】/g) || []).length;
  const factCnt = (mdText.match(/###### 【事実（根拠原典リンク・公開記録）】/g) || []).length;
  if (infCnt !== proposals.length) {
    errors.push(`inference section count ${infCnt} != expected ${proposals.length}`);
  }
  if (factCnt !== proposals.length) {
    errors.push(`fact section count ${factCnt} != expected ${proposals.length}`);
  }

  // 4. Already-ordered separation check
  const propById = new Map(proposals.map((p) => [p.id, p]));
  let currentGroup = null;
  for (const line of mdText.split(/\r?\n/)) {
    if (line.startsWith("#### 新規提案候補（急ぎ・仕込み）")) {
      currentGroup = "new";
    } else if (line.startsWith("#### 既発注・フォロー（新規提案候補から除外）")) {
      currentGroup = "ordered";
    } else if (line.startsWith("##### [")) {
      const m = /\(`([^`]+)`\)\s*$/.exec(line);
      if (m) {
        const pid = m[1];
        const prop = propById.get(pid);
        if (prop) {
          const isOrd = shared.isOrderedProposal(prop);
          if (isOrd && currentGroup !== "ordered") {
            errors.push(`ordered proposal ${pid} placed under group=${JSON.stringify(currentGroup)}`);
          }
          if (!isOrd && currentGroup !== "new") {
            errors.push(`new proposal ${pid} placed under group=${JSON.stringify(currentGroup)}`);
          }
        }
      }
    }
  }
  if (proposals.some((p) => shared.isOrderedProposal(p)) && !mdText.includes("【既発注分離明示】")) {
    errors.push("missing 【既発注分離明示】 callout");
  }

  // 5. Markdown links validity + no #page= on mayorPolicy links
  const links = Array.from(mdText.matchAll(MD_LINK_RE));
  if (links.length === 0) {
    errors.push("no markdown links found");
  }
  for (const match of links) {
    const label = match[1];
    const url = match[2];
    if (/\s/.test(url)) {
      errors.push(`markdown link URL contains whitespace: ${JSON.stringify(url)}`);
    }
    if (!shared.safeHttpUrl(url)) {
      errors.push(`invalid markdown link URL: ${JSON.stringify(url)} (label=${JSON.stringify(label)})`);
    }
  }
  for (const line of mdText.split(/\r?\n/)) {
    if (line.includes("**施政方針**:") && line.includes("#page=")) {
      errors.push(`mayorPolicy line must not contain #page=: ${line}`);
    }
  }

  // 6. Forbidden internal tokens and internalNote values
  for (const tok of meta.forbiddenVisibleTokens || []) {
    if (mdText.includes(tok)) {
      errors.push(`forbidden internal token leaked: ${JSON.stringify(tok)}`);
    }
  }
  for (const p of proposals) {
    const inote = String(p.internalNote || "").trim();
    if (inote.length >= 8 && mdText.includes(inote)) {
      errors.push(`internalNote leaked for proposal ${p.id}`);
    }
  }

  // 7. City summaries present
  for (const cid of targetCityIds) {
    const cname = cityNameMap.get(cid) || cid;
    if (!mdText.includes(`（${cid}）`) || !mdText.includes(cname)) {
      errors.push(`missing city section for ${cname} (${cid})`);
    }
  }
  if (!digestMode) {
    const councilSumCnt = (mdText.match(/### 直近の議会動向サマリ【事実】/g) || []).length;
    const bidSumCnt = (mdText.match(/### 直近の入札動向サマリ【事実】/g) || []).length;
    if (councilSumCnt !== targetCityIds.length) {
      errors.push("council trend summary count mismatch");
    }
    if (bidSumCnt !== targetCityIds.length) {
      errors.push("bid trend summary count mismatch");
    }
  }

  return errors;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(2);
  }

  if (args.help) {
    printHelp();
    process.exit(0);
  }

  const repoRoot = path.resolve(args.root);
  const { meta, shared, exporter } = loadAppModules(repoRoot);
  const cityOrder = meta.cities || [];
  const cityIdSet = new Set(cityOrder.map((c) => c.cityId));

  const cityArg = (!args.city || args.city === "all") ? "" : String(args.city).trim();
  const regionArg = args.region ? String(args.region).trim() : "";

  if (cityArg && !cityIdSet.has(cityArg)) {
    console.error(`ERROR: Unknown cityId: ${JSON.stringify(cityArg)}`);
    process.exit(2);
  }

  let targetCityIds;
  if (cityArg) {
    targetCityIds = [cityArg];
  } else if (regionArg) {
    targetCityIds = cityOrder.filter((c) => c.region === regionArg).map((c) => c.cityId);
    if (targetCityIds.length === 0) {
      console.error(`ERROR: Unknown region: ${JSON.stringify(regionArg)}`);
      process.exit(2);
    }
  } else {
    targetCityIds = cityOrder.map((c) => c.cityId);
  }

  let loaded;
  let md;
  try {
    loaded = loadRepoData(repoRoot, meta, shared, targetCityIds);
    const ctx = buildExportContext(meta, shared, loaded);
    md = exporter.buildCopilotBriefMarkdown(
      cityArg,
      args.generatedAt || null,
      ctx,
      { region: regionArg || undefined, digest: args.digest }
    );
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(2);
  }

  if (args.check) {
    const errors = checkBriefMarkdown(md, loaded.data, meta, shared, targetCityIds, args.digest);
    if (errors.length > 0) {
      for (const err of errors) {
        console.error(`FAIL: ${err}`);
      }
      process.exit(1);
    }
  }

  const targetIdSet = new Set(targetCityIds);
  const allTargetProps = ((loaded.data.proposals && loaded.data.proposals.items) || []).filter(
    (p) => targetIdSet.has(p.cityId)
  );
  const targetCount = args.digest
    ? allTargetProps.filter((p) => !shared.isOrderedProposal(p) && p.aiState === "urgent").length
    : allTargetProps.length;
  const byteLen = Buffer.byteLength(md, "utf8");

  if (args.output) {
    atomicWriteText(args.output, md);
    console.error(
      `OK exported=${args.output} city=${cityArg || "all"} proposals=${targetCount} bytes=${byteLen}`
    );
  } else if (args.check) {
    const linkCount = (md.match(MD_LINK_RE) || []).length;
    console.log(
      `OK check city=${cityArg || "all"} proposals=${targetCount} links=${linkCount} bytes=${byteLen}`
    );
  } else {
    process.stdout.write(md);
  }
}

main();
