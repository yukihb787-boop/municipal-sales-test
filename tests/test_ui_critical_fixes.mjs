import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

/* ==========================================================================
   Minimal Zero-Dependency HTML Parser & DOM Simulator for app.js verification
   ========================================================================== */
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function decodeEntities(str) {
  return String(str || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseAttributes(attrStr) {
  const attrs = {};
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ""));
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

class ClassList {
  constructor(el) {
    this.el = el;
  }
  _set() {
    const raw = (this.el.attrs.class || "").trim();
    return new Set(raw ? raw.split(/\s+/) : []);
  }
  _save(set) {
    this.el.attrs.class = Array.from(set).join(" ");
  }
  add(...names) {
    const s = this._set();
    for (const n of names) if (n) s.add(n);
    this._save(s);
  }
  remove(...names) {
    const s = this._set();
    for (const n of names) s.delete(n);
    this._save(s);
  }
  contains(name) {
    return this._set().has(name);
  }
  toggle(name, force) {
    const s = this._set();
    if (force === undefined) {
      if (s.has(name)) s.delete(name);
      else s.add(name);
    } else if (force) {
      s.add(name);
    } else {
      s.delete(name);
    }
    this._save(s);
    return s.has(name);
  }
}

class SimNode {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }
}

class SimText extends SimNode {
  constructor(text, doc) {
    super(3, doc);
    this.nodeValue = String(text || "");
  }
  get textContent() { return this.nodeValue; }
  set textContent(v) { this.nodeValue = String(v || ""); }
}

class SimElement extends SimNode {
  constructor(tagName, doc, attrs = {}) {
    super(1, doc);
    this.tagName = String(tagName || "").toUpperCase();
    this.attrs = {};
    this.listeners = new Map();
    this.style = {};
    this.classList = new ClassList(this);
    this.scrollTop = 0;
    this.offsetHeight = 56;
    this._value = "";
    this._checked = false;
    this._open = false;
    this.disabled = false;
    for (const [k, v] of Object.entries(attrs)) {
      this.setAttribute(k, v);
    }
  }

  get id() { return this.attrs.id || ""; }
  set id(v) { this.attrs.id = String(v); }
  get className() { return this.attrs.class || ""; }
  set className(v) { this.attrs.class = String(v); }
  get type() { return (this.attrs.type || "").toLowerCase(); }
  set type(v) { this.attrs.type = String(v); }

  get open() { return this._open; }
  set open(v) {
    this._open = Boolean(v);
    if (this._open) this.attrs.open = "";
    else delete this.attrs.open;
  }

  get checked() { return this._checked; }
  set checked(v) {
    this._checked = Boolean(v);
    if (this._checked) this.attrs.checked = "";
    else delete this.attrs.checked;
  }

  get value() {
    if (this.tagName === "TEXTAREA") return this._value;
    if (this.tagName === "SELECT") {
      if (this._value) return this._value;
      const opt = this.querySelector("option");
      return opt ? opt.value : "";
    }
    return this._value;
  }
  set value(v) {
    this._value = String(v === null || v === undefined ? "" : v);
    if (this.tagName === "INPUT") this.attrs.value = this._value;
  }

  setAttribute(name, value) {
    const k = String(name).toLowerCase();
    const v = String(value === undefined ? "" : value);
    this.attrs[k] = v;
    if (k === "value") this._value = v;
    if (k === "checked") this._checked = true;
    if (k === "open") this._open = true;
    if (k === "disabled") this.disabled = true;
  }

  getAttribute(name) {
    const k = String(name).toLowerCase();
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, String(name).toLowerCase());
  }

  removeAttribute(name) {
    const k = String(name).toLowerCase();
    delete this.attrs[k];
    if (k === "checked") this._checked = false;
    if (k === "open") this._open = false;
    if (k === "disabled") this.disabled = false;
  }

  appendChild(child) {
    if (child.parentNode) {
      const idx = child.parentNode.childNodes.indexOf(child);
      if (idx !== -1) child.parentNode.childNodes.splice(idx, 1);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get textContent() {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(val) {
    this.childNodes = [];
    if (val !== null && val !== undefined && String(val) !== "") {
      this.appendChild(new SimText(String(val), this.ownerDocument));
    }
    if (this.tagName === "TEXTAREA") this._value = String(val || "");
  }

  set innerHTML(html) {
    this.childNodes = [];
    parseHtmlInto(String(html || ""), this, this.ownerDocument);
    if (this.tagName === "TEXTAREA") {
      this._value = this.textContent;
    }
  }

  get innerHTML() {
    return serializeChildren(this);
  }

  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  select() {}
  scrollIntoView() {
    this._scrolledIntoView = true;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  dispatchEvent(ev) {
    ev.target = ev.target || this;
    let cur = this;
    while (cur) {
      ev.currentTarget = cur;
      const list = cur.listeners && cur.listeners.get(ev.type);
      if (list) {
        for (const fn of list.slice()) {
          fn.call(cur, ev);
        }
      }
      if (ev.bubbles === false) break;
      cur = cur.parentNode;
    }
    if (ev.bubbles !== false && this.ownerDocument) {
      const dList = this.ownerDocument.listeners.get(ev.type);
      if (dList) {
        ev.currentTarget = this.ownerDocument;
        for (const fn of dList.slice()) fn.call(this.ownerDocument, ev);
      }
    }
  }

  click() {
    if (this.tagName === "INPUT" && this.type === "checkbox") {
      this.checked = !this.checked;
      this.dispatchEvent({ type: "change", bubbles: true, preventDefault() {} });
      return;
    }
    if (this.tagName === "INPUT" && this.type === "radio") {
      const name = this.getAttribute("name");
      if (name && this.ownerDocument) {
        this.ownerDocument.querySelectorAll(`input[name="${name}"]`).forEach((r) => {
          r.checked = (r === this);
        });
      } else {
        this.checked = true;
      }
      this.dispatchEvent({ type: "change", bubbles: true, preventDefault() {} });
      return;
    }
    this.dispatchEvent({ type: "click", bubbles: true, preventDefault() {} });
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.childNodes) {
        if (ch.nodeType === 1) {
          if (matchesSelector(ch, selector)) out.push(ch);
          walk(ch);
        }
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function serializeChildren(el) {
  return el.childNodes.map((n) => {
    if (n.nodeType === 3) return n.nodeValue;
    const tag = n.tagName.toLowerCase();
    const attrStr = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${v}"`).join("");
    if (VOID_TAGS.has(tag)) return `<${tag}${attrStr}>`;
    return `<${tag}${attrStr}>${serializeChildren(n)}</${tag}>`;
  }).join("");
}

function matchesSimple(el, part) {
  let rest = part.trim();
  if (!rest) return false;
  // Support :checked pseudo
  let needChecked = false;
  if (rest.endsWith(":checked")) {
    needChecked = true;
    rest = rest.slice(0, -":checked".length);
  }
  if (needChecked && !el.checked) return false;

  // Tag
  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  // Loop over #id, .class, [attr], [attr="val"]
  while (rest.length > 0) {
    if (rest[0] === "#") {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === ".") {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === "[") {
      const m = /^\[([^\s=\]]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest);
      if (!m) return false;
      const attrName = m[1].toLowerCase();
      const expected = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
      if (expected === undefined) {
        if (!el.hasAttribute(attrName)) return false;
      } else {
        if (el.getAttribute(attrName) !== expected) return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  const groups = String(selector).split(",").map((s) => s.trim()).filter(Boolean);
  for (const group of groups) {
    const parts = group.split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    if (!matchesSimple(el, parts[parts.length - 1])) continue;
    if (parts.length === 1) return true;
    let cur = el.parentNode;
    let idx = parts.length - 2;
    while (cur && cur.nodeType === 1 && idx >= 0) {
      if (matchesSimple(cur, parts[idx])) idx -= 1;
      cur = cur.parentNode;
    }
    if (idx < 0) return true;
  }
  return false;
}

function parseHtmlInto(html, root, doc) {
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([\s\S]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    const parent = stack[stack.length - 1];
    if (m[0].startsWith("<!--")) {
      continue;
    } else if (m[1]) {
      const closing = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tagName === closing) {
          if (closing === "TEXTAREA") {
            stack[i]._value = stack[i].textContent;
          }
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrs = parseAttributes(m[3] || "");
      const selfClosing = m[4] === "/" || VOID_TAGS.has(tag);
      const el = new SimElement(tag, doc, attrs);
      parent.appendChild(el);
      if (!selfClosing) {
        stack.push(el);
      }
    } else if (m[5]) {
      parent.appendChild(new SimText(decodeEntities(m[5]), doc));
    }
  }
}

function createAppHarness(opts = {}) {
  const html = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
  const appMetaJs = fs.readFileSync(path.join(REPO_ROOT, "assets/app-meta.js"), "utf8");
  const appSharedJs = fs.readFileSync(path.join(REPO_ROOT, "assets/app-shared.js"), "utf8");
  const appDataJs = fs.readFileSync(path.join(REPO_ROOT, "assets/app-data.js"), "utf8");
  const appNotesJs = fs.readFileSync(path.join(REPO_ROOT, "assets/app-notes.js"), "utf8");
  const appExportJs = fs.readFileSync(path.join(REPO_ROOT, "assets/app-export.js"), "utf8");
  const appJs = fs.readFileSync(path.join(REPO_ROOT, "assets/app.js"), "utf8");

  const storageMap = opts.storageMap || new Map();
  const localStorage = {
    getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
    setItem(k, v) { storageMap.set(k, String(v)); },
    removeItem(k) { storageMap.delete(k); }
  };

  const doc = {
    listeners: new Map(),
    visibilityState: "visible",
    activeElement: null,
    documentElement: { style: { setProperty() {} } },
    body: null,
    createElement(tag) { return new SimElement(tag, doc); },
    getElementById(id) {
      return root.querySelector(`#${id}`);
    },
    querySelector(sel) { return root.querySelector(sel); },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const list = this.listeners.get(ev.type) || [];
      for (const fn of list.slice()) fn.call(doc, ev);
    },
    execCommand() { return true; }
  };

  const root = new SimElement("html", doc);
  const headEl = new SimElement("head", doc);
  root.appendChild(headEl);
  doc.head = headEl;
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const bodyEl = new SimElement("body", doc);
  bodyEl.innerHTML = bodyMatch ? bodyMatch[1] : html;
  root.appendChild(bodyEl);
  doc.body = bodyEl;

  // Intercept dynamic <script> loading (e.g. lazy-loaded assets/app-export.js)
  const loadedScripts = [];
  const origAppendChild = SimElement.prototype.appendChild;
  const interceptAppend = function (child) {
    origAppendChild.call(this, child);
    if (child && String(child.tagName || "").toUpperCase() === "SCRIPT") {
      const src = child.src || child.getAttribute("src") || "";
      loadedScripts.push(src);
      Promise.resolve().then(() => {
        if (typeof opts.shouldFailScript === "function" && opts.shouldFailScript(src)) {
          if (typeof child.onerror === "function") child.onerror(new Error("script load failed"));
          return;
        }
        if (src === "assets/app-export.js") {
          vm.runInNewContext(appExportJs, sandbox, { filename: "assets/app-export.js" });
        }
        if (typeof child.onload === "function") child.onload();
      });
    }
    return child;
  };
  headEl.appendChild = interceptAppend;
  bodyEl.appendChild = interceptAppend;

  // History simulation (tracks entries, index, pushState, replaceState, back, go)
  const historyEntries = [{ state: null, hash: opts.initialHash || "#home" }];
  let historyIdx = 0;

  const locationObj = {
    protocol: "http:",
    hostname: "localhost",
    get hash() { return historyEntries[historyIdx].hash; },
    set hash(v) {
      const h = String(v).startsWith("#") ? String(v) : "#" + String(v);
      historyEntries.splice(historyIdx + 1);
      historyEntries.push({ state: null, hash: h });
      historyIdx = historyEntries.length - 1;
      dispatchWindowEvent({ type: "hashchange" });
    }
  };

  const historyObj = {
    scrollRestoration: "auto",
    get length() { return historyEntries.length; },
    get state() { return historyEntries[historyIdx].state; },
    pushState(st, _title, url) {
      const h = url ? (String(url).includes("#") ? String(url).slice(String(url).indexOf("#")) : locationObj.hash) : locationObj.hash;
      historyEntries.splice(historyIdx + 1);
      historyEntries.push({ state: st, hash: h });
      historyIdx = historyEntries.length - 1;
    },
    replaceState(st, _title, url) {
      const h = url ? (String(url).includes("#") ? String(url).slice(String(url).indexOf("#")) : locationObj.hash) : locationObj.hash;
      historyEntries[historyIdx] = { state: st, hash: h };
    },
    back() {
      this.go(-1);
    },
    go(delta) {
      const next = historyIdx + delta;
      if (next < 0 || next >= historyEntries.length) return;
      historyIdx = next;
      const entry = historyEntries[historyIdx];
      dispatchWindowEvent({ type: "popstate", state: entry.state });
    }
  };

  const windowListeners = new Map();
  function dispatchWindowEvent(ev) {
    const list = windowListeners.get(ev.type) || [];
    for (const fn of list.slice()) fn.call(win, ev);
  }

  let onlineFlag = opts.online !== undefined ? Boolean(opts.online) : true;
  const copiedTexts = [];
  const navigatorObj = {
    get onLine() { return onlineFlag; },
    set onLine(v) { onlineFlag = Boolean(v); },
    clipboard: {
      writeText: async (text) => {
        copiedTexts.push(String(text));
      }
    }
  };

  const downloads = [];
  const blobUrlMap = new Map();
  let blobUrlSeq = 1;
  const OrigCreateElement = doc.createElement.bind(doc);
  doc.createElement = function (tag) {
    const el = OrigCreateElement(tag);
    if (String(tag).toLowerCase() === "a") {
      const origClick = el.click.bind(el);
      el.click = function () {
        const href = el.href || el.getAttribute("href") || "";
        const downloadName = el.download || el.getAttribute("download") || "";
        if (downloadName && blobUrlMap.has(href)) {
          const blob = blobUrlMap.get(href);
          downloads.push({
            filename: downloadName,
            type: (blob.opts && blob.opts.type) || "",
            content: Array.isArray(blob.parts) ? blob.parts.join("") : ""
          });
        }
        return origClick();
      };
    }
    return el;
  };

  class SimURL extends URL {
    static createObjectURL(blob) {
      const id = "blob:sim/" + blobUrlSeq++;
      blobUrlMap.set(id, blob);
      return id;
    }
    static revokeObjectURL(id) {
      blobUrlMap.delete(id);
    }
  }

  const fetchCalls = [];
  async function simFetch(reqPath) {
    fetchCalls.push(reqPath);
    if (!onlineFlag && opts.failFetchWhenOffline) {
      throw new Error("Offline");
    }
    const cleanPath = String(reqPath).replace(/^\.\//, "");
    if (typeof opts.shouldFailFetch === "function" && opts.shouldFailFetch(cleanPath)) {
      return { ok: false, status: 500, statusText: "Internal Server Error", async json() { return {}; } };
    }
    const absPath = path.join(REPO_ROOT, cleanPath);
    if (!fs.existsSync(absPath)) {
      return { ok: false, status: 404, statusText: "Not Found", async json() { return {}; } };
    }
    const text = fs.readFileSync(absPath, "utf8");
    const parsed = JSON.parse(text);
    if (opts.overrideJson && typeof opts.overrideJson[cleanPath] === "function") {
      opts.overrideJson[cleanPath](parsed);
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async json() { return parsed; }
    };
  }

  class SimFileReader {
    readAsText(file) {
      this.result = typeof file === "string" ? file : (file && file._content !== undefined ? file._content : "");
      if (typeof this.onload === "function") this.onload();
    }
  }

  const pendingTimers = new Map();
  let timerSeq = 1;
  const realSetTimeout = setTimeout;
  const realClearTimeout = clearTimeout;
  const recordedTimeouts = [];

  const win = {
    document: doc,
    location: locationObj,
    history: historyObj,
    localStorage,
    navigator: navigatorObj,
    fetch: simFetch,
    FileReader: SimFileReader,
    URL: SimURL,
    URLSearchParams,
    scrollY: 0,
    pageYOffset: 0,
    scrollTo(_x, y) { this.scrollY = y; this.pageYOffset = y; },
    requestAnimationFrame(fn) { fn(); },
    open() {},
    setTimeout(fn, ms) {
      recordedTimeouts.push(ms);
      const id = timerSeq++;
      const handle = realSetTimeout(() => {
        pendingTimers.delete(id);
        fn();
      }, ms);
      pendingTimers.set(id, { handle, fn, ms });
      return id;
    },
    clearTimeout(id) {
      const t = pendingTimers.get(id);
      if (t) {
        realClearTimeout(t.handle);
        pendingTimers.delete(id);
      }
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatchEvent: dispatchWindowEvent
  };
  win.window = win;

  const sandbox = {
    window: win,
    document: doc,
    location: locationObj,
    history: historyObj,
    localStorage,
    navigator: navigatorObj,
    fetch: simFetch,
    FileReader: SimFileReader,
    URL: SimURL,
    URLSearchParams,
    Blob: class SimBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    setTimeout: win.setTimeout.bind(win),
    clearTimeout: win.clearTimeout.bind(win),
    console
  };

  vm.runInNewContext(appMetaJs, sandbox, { filename: "assets/app-meta.js" });
  vm.runInNewContext(appSharedJs, sandbox, { filename: "assets/app-shared.js" });
  vm.runInNewContext(appDataJs, sandbox, { filename: "assets/app-data.js" });
  vm.runInNewContext(appNotesJs, sandbox, { filename: "assets/app-notes.js" });
  // assets/app-export.js is intentionally NOT executed at boot (lazy-loaded on MD export)
  vm.runInNewContext(appJs, sandbox, { filename: "assets/app.js" });
  doc.dispatchEvent({ type: "DOMContentLoaded" });

  async function flushMicrotasks(n = 8) {
    for (let i = 0; i < n; i += 1) {
      await new Promise((r) => realSetTimeout(r, 5));
    }
  }

  return {
    win,
    doc,
    storageMap,
    historyEntries,
    getHistoryIndex: () => historyIdx,
    fetchCalls,
    loadedScripts,
    recordedTimeouts,
    copiedTexts,
    downloads,
    flushMicrotasks,
    setOnline(val) {
      navigatorObj.onLine = val;
      dispatchWindowEvent({ type: val ? "online" : "offline" });
    },
    cleanup() {
      for (const [, t] of pendingTimers) realClearTimeout(t.handle);
      pendingTimers.clear();
    }
  };
}

/* ==========================================================================
   Service Worker Simulator (tests sw.js caching, 503, JSON check, 2.5s timeout)
   ========================================================================== */
async function runServiceWorkerTests() {
  const swCode = fs.readFileSync(path.join(REPO_ROOT, "sw.js"), "utf8");
  const versionMatch = /const\s+VERSION\s*=\s*"([^"]+)"/.exec(swCode);
  assert.ok(versionMatch, "sw.js must define VERSION");
  assert.match(versionMatch[1], /^v\d+-\d+$/, `sw.js VERSION must match v<major>-<minor>, got ${versionMatch[1]}`);
  const shellMatch = /const\s+SHELL\s*=\s*\[([\s\S]*?)\];/.exec(swCode);
  const dataMatch = /const\s+DATA\s*=\s*\[([\s\S]*?)\];/.exec(swCode);
  assert.ok(shellMatch && dataMatch, "sw.js must define SHELL and DATA");
  assert.ok(!shellMatch[1].includes('"./"'), "sw.js SHELL must not duplicate './' alongside './index.html'");
  assert.ok(shellMatch[1].includes('"./index.html"'), "sw.js SHELL must cache ./index.html");
  assert.ok(dataMatch[1].includes('"./data/bids/index.json"'), "sw.js DATA must precache ./data/bids/index.json");
  assert.ok(!dataMatch[1].includes('"./data/bids.json"'), "sw.js DATA must NOT precache monolithic ./data/bids.json");
  assert.ok(!dataMatch[1].includes('"./config/product-keywords.json"'), "sw.js DATA must NOT precache ./config/product-keywords.json (runtime cached)");
  assert.ok(!dataMatch[1].includes('"./state/collection-ledger.json"'), "sw.js DATA must NOT precache ./state/collection-ledger.json (runtime cached)");
  assert.ok(dataMatch[1].includes('"./state/proposal-review-summary.json"'), "sw.js DATA must cache ./state/proposal-review-summary.json");
  assert.ok(swCode.includes('url.pathname.includes("/state/")'), "sw.js fetch handler must treat /state/ as data");
  assert.ok(swCode.includes('url.pathname.endsWith("/config/product-keywords.json")'), "sw.js fetch handler must runtime-cache product-keywords.json");
  assert.ok(shellMatch[1].includes('"./assets/app-meta.js"'), "sw.js SHELL must cache ./assets/app-meta.js");
  assert.ok(shellMatch[1].includes('"./assets/app-shared.js"'), "sw.js SHELL must cache ./assets/app-shared.js");
  assert.ok(shellMatch[1].includes('"./assets/app-data.js"'), "sw.js SHELL must cache ./assets/app-data.js");
  assert.ok(shellMatch[1].includes('"./assets/app-notes.js"'), "sw.js SHELL must cache ./assets/app-notes.js");
  assert.ok(shellMatch[1].includes('"./assets/app-export.js"'), "sw.js SHELL must keep ./assets/app-export.js for offline MD export");
  assert.ok(shellMatch[1].includes('"./assets/icon.svg"'), "sw.js SHELL must cache ./assets/icon.svg");
  for (const legacyPng of [
    "./assets/icon-192.png",
    "./assets/icon-512.png",
    "./assets/apple-touch-icon.png",
    "./assets/favicon.png",
  ]) {
    assert.ok(!swCode.includes(`"${legacyPng}"`), `sw.js SHELL must not cache removed ${legacyPng}`);
  }

  const listeners = new Map();
  const cacheStore = new Map();
  const fakeCaches = {
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        async put(req, res) {
          const key = typeof req === "string" ? req : req.url;
          bucket.set(key, res);
        },
        async addAll() {}
      };
    },
    async match(req) {
      const key = typeof req === "string" ? req : req.url;
      for (const bucket of cacheStore.values()) {
        if (bucket.has(key)) return bucket.get(key);
      }
      return undefined;
    },
    async keys() { return Array.from(cacheStore.keys()); },
    async delete(k) { return cacheStore.delete(k); }
  };

  let mockFetchImpl = async () => { throw new Error("not set"); };

  const swSelf = {
    location: { origin: "https://example.test" },
    addEventListener(type, fn) { listeners.set(type, fn); },
    skipWaiting: async () => {},
    clients: { claim: async () => {} }
  };

  vm.runInNewContext(swCode, {
    self: swSelf,
    caches: fakeCaches,
    fetch: (req, init) => mockFetchImpl(req, init),
    URL,
    Response,
    Headers,
    AbortController,
    setTimeout,
    clearTimeout,
    Promise,
    Error
  }, { filename: "sw.js" });

  const fetchHandler = listeners.get("fetch");
  assert.ok(fetchHandler, "sw.js must register fetch listener");

  function dispatchSwFetch(url) {
    let responsePromise = null;
    fetchHandler({
      request: { url, method: "GET" },
      respondWith(p) { responsePromise = p; }
    });
    assert.ok(responsePromise, `SW should respondWith for ${url}`);
    return responsePromise;
  }

  // 1. Valid 200 JSON gets cached and returned
  mockFetchImpl = async () => new Response(JSON.stringify({ ok: 1 }), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
  const resOk = await dispatchSwFetch("https://example.test/data/manifest.json");
  assert.equal(resOk.status, 200);
  const cachedAfterOk = await fakeCaches.match("https://example.test/data/manifest.json");
  assert.ok(cachedAfterOk, "Valid 200 JSON must be cached");

  // 2. 502 error must NOT overwrite cache; must return previous good cached JSON
  mockFetchImpl = async () => new Response("Bad Gateway", {
    status: 502,
    headers: { "Content-Type": "text/html" }
  });
  const resAfter502 = await dispatchSwFetch("https://example.test/data/manifest.json");
  assert.equal(resAfter502.status, 200, "502 should fall back to cached good JSON");
  const jsonAfter502 = await resAfter502.clone().json();
  assert.equal(jsonAfter502.ok, 1, "Good cached JSON must not be poisoned by 502");

  // 3. 200 OK captive-portal HTML must NOT overwrite cache; must fall back to cached good JSON
  mockFetchImpl = async () => new Response("<html>Wi-Fi Login</html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" }
  });
  const resAfterHtml = await dispatchSwFetch("https://example.test/data/manifest.json");
  assert.equal(resAfterHtml.status, 200);
  const jsonAfterHtml = await resAfterHtml.clone().json();
  assert.equal(jsonAfterHtml.ok, 1, "Captive portal HTML must not poison JSON cache");

  // 4. Cache miss while offline must return 503 JSON Response (never undefined)
  mockFetchImpl = async () => { throw new Error("network_down"); };
  const resMiss = await dispatchSwFetch("https://example.test/data/council/kasukabe.json");
  assert.ok(resMiss instanceof Response, "Cache miss must return Response (not undefined)");
  assert.equal(resMiss.status, 503, "Cache miss must return HTTP 503");
  assert.ok(resMiss.headers.get("content-type").includes("application/json"), "503 response must be JSON");
  const missBody = await resMiss.json();
  assert.equal(missBody.error, "offline_unavailable");

  // 4b. config/product-keywords.json: cache miss 503 JSON, 200 JSON cached, 502 HTML guarded
  const pkUrl = "https://example.test/config/product-keywords.json";
  mockFetchImpl = async () => { throw new Error("network_down"); };
  const pkMiss = await dispatchSwFetch(pkUrl);
  assert.ok(pkMiss instanceof Response, "product-keywords cache miss must return Response");
  assert.equal(pkMiss.status, 503, "product-keywords cache miss must return HTTP 503");
  assert.ok(pkMiss.headers.get("content-type").includes("application/json"));
  const pkMissBody = await pkMiss.json();
  assert.equal(pkMissBody.error, "offline_unavailable");

  mockFetchImpl = async () => new Response(JSON.stringify({ count: 42, items: [] }), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
  const pkOk = await dispatchSwFetch(pkUrl);
  assert.equal(pkOk.status, 200);
  assert.ok(await fakeCaches.match(pkUrl), "product-keywords.json 200 JSON must be cached");

  mockFetchImpl = async () => new Response("Bad Gateway", {
    status: 502,
    headers: { "Content-Type": "text/html" }
  });
  const pkAfter502 = await dispatchSwFetch(pkUrl);
  assert.equal(pkAfter502.status, 200, "product-keywords.json 502 must fall back to cached JSON");
  const pkCachedJson = await pkAfter502.clone().json();
  assert.equal(pkCachedJson.count, 42, "product-keywords.json cache must not be poisoned by 502");

  // 4c. state/collection-ledger.json: runtime-cached on demand
  const ledgerUrl = "https://example.test/state/collection-ledger.json";
  mockFetchImpl = async () => new Response(JSON.stringify({ schemaVersion: 3, cells: [] }), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
  const ledOk = await dispatchSwFetch(ledgerUrl);
  assert.equal(ledOk.status, 200);
  assert.ok(await fakeCaches.match(ledgerUrl), "collection-ledger.json 200 JSON must be runtime-cached");

  // 4d. Navigation fallback: './' serves cached './index.html' offline
  const idxBucket = await fakeCaches.open(versionMatch[1]);
  await idxBucket.put("./index.html", new Response("<!doctype html><title>cached</title>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" }
  }));
  mockFetchImpl = async () => { throw new Error("network_down"); };
  const dirNavRes = await dispatchSwFetch("https://example.test/");
  assert.equal(dirNavRes.status, 200, "'/' offline navigation must fall back to cached ./index.html");
  assert.ok((await dirNavRes.text()).includes("cached"));

  // 5. Lie-Fi hang (>2.5s) must timeout around 2.5s and return cached good JSON
  mockFetchImpl = (_req, init) => new Promise((_resolve, reject) => {
    if (init && init.signal) {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }
  });
  const t0 = Date.now();
  const resTimeout = await dispatchSwFetch("https://example.test/data/manifest.json");
  const elapsed = Date.now() - t0;
  assert.equal(resTimeout.status, 200, "Lie-Fi timeout must return cached JSON");
  assert.ok(elapsed >= 2300 && elapsed < 3500, `Timeout should fire around 2500ms, got ${elapsed}ms`);
  console.log("PASS [C-4 SW]: VERSION=" + versionMatch[1] + ", JSON-only cache, 502/HTML guard, 503 JSON miss, 2.5s Lie-Fi fallback (" + elapsed + "ms)");
}

/* ==========================================================================
   Main UI & Integration Simulation Tests (C-1, C-3, C-4, C-5, C-6)
   ========================================================================== */
async function runUiTests() {
  const sharedStorage = new Map();
  const app = createAppHarness({ storageMap: sharedStorage });

  try {
    await app.flushMicrotasks();
    const { doc } = app;

    // -----------------------------------------------------------------------
    // Branding: Public Eye nickname & subtitle only, original vector icon.svg
    // -----------------------------------------------------------------------
    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
    assert.match(indexHtml, /<title>[^<]*パブリック・アイ[^<]*<\/title>/, "index.html title must include パブリック・アイ");
    assert.ok(indexHtml.includes('<link rel="icon" href="assets/icon.svg">'), "index.html must link assets/icon.svg as favicon");
    assert.ok(indexHtml.includes('<link rel="apple-touch-icon" href="assets/icon.svg">'), "index.html must link assets/icon.svg as apple-touch-icon");
    assert.ok(!indexHtml.includes("data:image/png;base64"), "index.html must not inline base64 PNG data URI");

    const brandBtn = doc.getElementById("btn-brand-home");
    assert.ok(brandBtn, "Header must contain #btn-brand-home");
    assert.equal(brandBtn.querySelector(".brand-icon"), null, "Header brand must NOT render .brand-icon");
    assert.equal(brandBtn.querySelector("img"), null, "Header brand must NOT render any <img>");
    assert.equal(brandBtn.querySelector(".brand-title").textContent.trim(), "パブリック・アイ");
    assert.equal(brandBtn.querySelector(".brand-sub").textContent.trim(), "自治体営業参謀");

    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "manifest.webmanifest"), "utf8"));
    assert.equal(manifest.short_name, "パブリック・アイ");
    assert.ok(manifest.name.includes("パブリック・アイ"));
    const svgIconEntry = manifest.icons.find(
      (i) => i.src === "assets/icon.svg" && i.sizes === "any" && i.type === "image/svg+xml" && i.purpose === "any"
    );
    assert.ok(svgIconEntry, "manifest.webmanifest must register assets/icon.svg with sizes=any, type=image/svg+xml, purpose=any");
    assert.ok(!manifest.icons.some((i) => String(i.src || "").endsWith(".png")), "manifest.webmanifest must not reference .png icons");

    const iconSvg = fs.readFileSync(path.join(REPO_ROOT, "assets/icon.svg"), "utf8");
    assert.ok(iconSvg.includes('viewBox="0 0 512 512"'), "assets/icon.svg must declare viewBox=\"0 0 512 512\"");
    assert.ok(iconSvg.includes("<rect"), "assets/icon.svg must contain vector <rect> elements");
    assert.ok(iconSvg.includes("<path"), "assets/icon.svg must contain vector <path> element");
    assert.ok(!iconSvg.includes("<image"), "assets/icon.svg must not contain <image>");
    assert.ok(!iconSvg.includes("data:image/png;base64"), "assets/icon.svg must not embed base64 PNG");

    for (const rel of ["assets/icon-192.png", "assets/icon-512.png", "assets/apple-touch-icon.png", "assets/favicon.png"]) {
      assert.ok(!fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} must be removed`);
    }
    console.log("PASS [Branding]: パブリック・アイ nickname kept, header icon removed, original vector assets/icon.svg restored");

    // -----------------------------------------------------------------------
    // Dynamic manifest / baseline / dataset references (F-03: no hardcoded snapshot counts)
    // -----------------------------------------------------------------------
    const dataManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/manifest.json"), "utf8"));
    const baselineJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "state/validation-baseline.json"), "utf8"));
    const proposalsJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/proposals.json"), "utf8"));
    const bidsJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/bids/index.json"), "utf8"));
    const budgetsData = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/budgets.json"), "utf8"));
    const councilIndexJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/council/index.json"), "utf8"));
    const cityNameById = new Map(councilIndexJson.cities.map((c) => [c.cityId, c.name]));

    assert.equal(proposalsJson.items.length, dataManifest.layers.proposals.count, "proposals count must match manifest");
    assert.ok(proposalsJson.items.length >= baselineJson.layers.proposals, "proposals count must not regress below baseline");
    assert.equal(bidsJson.items.length, dataManifest.layers.bids.count, "bids count must match manifest");
    assert.ok(bidsJson.items.length >= baselineJson.layers.bids, "bids count must not regress below baseline");
    assert.equal(budgetsData.items.length, dataManifest.layers.budgets.count, "budgets count must match manifest");

    // -----------------------------------------------------------------------
    // C-1: Home city cards (urgent count, no full budget summary)
    // -----------------------------------------------------------------------
    const firstCityId = councilIndexJson.cities[0].cityId;
    const firstCityCard = doc.querySelector(`[data-city-card="${firstCityId}"]`);
    assert.ok(firstCityCard, `Home should render ${firstCityId} city card`);
    const urgentProp = proposalsJson.items.find((p) => !p.isAlreadyOrdered && p.aiState === "urgent");
    assert.ok(urgentProp, "Expected at least one urgent proposal in data");
    const urgentCityBudget = budgetsData.items.find((b) => b.cityId === urgentProp.cityId);
    const urgentCityCard = doc.querySelector(`[data-city-card="${urgentProp.cityId}"]`);
    assert.ok(urgentCityCard, `Home should render ${urgentProp.cityId} city card`);
    assert.ok(urgentCityCard.querySelector("[data-city-urgent-count]"), "Home city card with urgent proposal should display urgent proposal count badge");
    if (urgentCityBudget && urgentCityBudget.title) {
      assert.ok(!urgentCityCard.textContent.includes(urgentCityBudget.title), "Home city card must NOT include full budget summary text");
    }

    // -----------------------------------------------------------------------
    // C-1: City Detail section order, anchor chips, bids 3+accordion, plan-budget closed
    // -----------------------------------------------------------------------
    const bidCountsByCity = new Map();
    for (const b of bidsJson.items) {
      bidCountsByCity.set(b.cityId, (bidCountsByCity.get(b.cityId) || 0) + 1);
    }
    const detailCityId = councilIndexJson.cities.find(
      (c) => (bidCountsByCity.get(c.cityId) || 0) > 3 && proposalsJson.items.some((p) => p.cityId === c.cityId && Array.isArray(p.checkQuestions) && p.checkQuestions.length > 0)
    )?.cityId;
    assert.ok(detailCityId, "Expected a city with >3 bids and at least one proposal with checkQuestions");
    const ageoOpenBtn = doc.querySelector(`[data-open-city="${detailCityId}"]`);
    assert.ok(ageoOpenBtn, `Should find ${detailCityId} open button`);
    ageoOpenBtn.click();
    await app.flushMicrotasks();

    const anchorBar = doc.getElementById("city-anchor-bar");
    assert.ok(anchorBar, "City detail should have anchor chip bar under hero");
    const anchorLabels = anchorBar.querySelectorAll("button").map((b) => b.textContent);
    assert.equal(anchorLabels.length, 4, "Should have 4 anchor chips");
    assert.ok(anchorLabels[0].includes("仮説"));
    assert.ok(anchorLabels[1].includes("議会"));
    assert.ok(anchorLabels[2].includes("入札"));
    assert.ok(anchorLabels[3].includes("計画・予算"));

    const citySections = doc.querySelectorAll("[data-city-section]").map((s) => s.getAttribute("data-city-section"));
    assert.deepEqual(
      citySections,
      ["proposals", "council", "bids", "plan-budget"],
      "City detail section order must be proposals -> council -> bids -> plan-budget"
    );

    const recentBidsCards = doc.getElementById("city-recent-bids-list").querySelectorAll(".item-card");
    assert.equal(recentBidsCards.length, 3, "City detail bids should show latest 3 cards initially");
    const moreBidsAcc = doc.getElementById("city-bids-more-accordion");
    assert.ok(moreBidsAcc, `${detailCityId} (>3 bids) should have collapsible remaining bids accordion`);
    assert.equal(moreBidsAcc.open, false, "Remaining bids accordion must be initially closed");

    const planBudgetAcc = doc.getElementById("city-plan-budget-accordion");
    assert.ok(planBudgetAcc, "City detail should have plan-budget accordion");
    assert.equal(planBudgetAcc.open, false, "Plan-budget accordion must be initially closed");

    // Proposal card has 30s summary + confidence badge + lastVerifiedAt + first check question
    const firstPropCard = doc.querySelector("#city-sec-proposals [data-proposal-card]");
    assert.ok(firstPropCard, "Ageo should have proposal card");
    const cardSummary30 = firstPropCard.querySelector('[data-proposal-summary30="card"]');
    assert.ok(cardSummary30, "Proposal card should display 30s summary block");
    assert.ok(cardSummary30.textContent.includes("30秒サマリ"), "Card summary should show Japanese label '30秒サマリ'");
    assert.ok(cardSummary30.textContent.includes("確度: "), "Card summary should show confidence badge");
    assert.ok(cardSummary30.textContent.includes("最終確認: "), "Card summary should show last verified date");
    assert.ok(cardSummary30.textContent.includes("確度の理由:"), "Card summary should show confidence reason");
    assert.match(cardSummary30.getAttribute("data-confidence-level") || "", /^(高|中|低)$/);
    assert.match(cardSummary30.getAttribute("data-last-verified-at") || "", /^\d{4}-\d{2}-\d{2}$/);
    const qPreview = firstPropCard.querySelector(".proposal-question-preview");
    assert.ok(qPreview, "Proposal card should display question preview");
    assert.ok(qPreview.textContent.includes("確認質問（全"), "Proposal card should show question count");

    console.log("PASS [C-1]: Home card shortened + urgent badge, City detail order & accordions, Proposal card question preview");

    // -----------------------------------------------------------------------
    // C-1 & C-3 & C-6: Proposal modal order, autosave, reload persistence, nested footer back, popstate
    // -----------------------------------------------------------------------
    const openPropBtn = doc.querySelector('#city-sec-proposals [data-open-proposal]');
    assert.ok(openPropBtn, "Should find proposal detail button");
    const propId = openPropBtn.getAttribute("data-open-proposal");
    openPropBtn.click();
    await app.flushMicrotasks();

    // Check C-6 pushState({modal: 1})
    assert.equal(app.win.history.state.modal, 1, "Opening modal should pushState with modal: 1");

    // Check C-1 Proposal modal section order
    const modalBody = doc.getElementById("modal-body");
    const propSections = modalBody.querySelectorAll("[data-proposal-section]").map((s) => s.getAttribute("data-proposal-section"));
    assert.deepEqual(
      propSections,
      ["alert-dept", "questions", "why-now", "evidence", "memo"],
      "Proposal modal section order must be alert-dept -> questions -> why-now -> evidence -> memo"
    );
    const modalSummary30 = modalBody.querySelector('[data-proposal-section="alert-dept"] [data-proposal-summary30="modal"]');
    assert.ok(modalSummary30, "Proposal modal must display 30s summary at top inside alert-dept section");
    assert.ok(modalSummary30.textContent.includes("30秒サマリ"), "Modal summary must show '30秒サマリ'");
    assert.ok(modalSummary30.textContent.includes("確度の理由:"), "Modal summary must show confidence reason");
    assert.ok(modalSummary30.textContent.includes("最終確認: "), "Modal summary must show last verified date");
    assert.ok(!modalBody.textContent.includes("summary30"), "Proposal modal must not expose English key summary30");
    assert.ok(!modalBody.textContent.includes("confidence"), "Proposal modal must not expose English key confidence");
    assert.ok(!modalBody.textContent.includes("lastVerifiedAt"), "Proposal modal must not expose English key lastVerifiedAt");
    assert.ok(
      propSections.indexOf("questions") < propSections.indexOf("evidence"),
      "Check questions must appear before evidence in proposal modal"
    );

    const evDisclosures = doc.querySelectorAll("#modal-evidence-section details.evidence-disclosure");
    assert.equal(evDisclosures.length, 4, "Evidence section should have 4 collapsible category disclosures");
    for (const d of evDisclosures) {
      assert.equal(d.open, false, "Evidence category disclosures must be initially closed");
    }

    // C-3: Immediate auto-save on checkbox (stable ID), decision chip, nextDate
    const firstCheckbox = doc.querySelector('#modal-check-questions input[type="checkbox"]');
    assert.ok(firstCheckbox, "Should find check question checkbox");
    const firstQId = firstCheckbox.getAttribute("data-q-id");
    assert.ok(firstQId && firstQId.startsWith(propId + "_q"), `Expected stable q-id for ${propId}, got ${firstQId}`);
    firstCheckbox.click();
    let savedNotes = JSON.parse(sharedStorage.get("msl_v254_user_notes") || "{}");
    assert.ok(savedNotes[propId] && savedNotes[propId].checked.includes(firstQId), "Checkbox change must immediately save stable ID to msl_v254_user_notes");

    const statusText1 = doc.getElementById("modal-autosave-status").textContent;
    assert.match(statusText1, /^保存済み \d{2}:\d{2}$/, "Autosave status should display '保存済み HH:MM'");

    const attackChip = doc.querySelector('#modal-decision-chips [data-dec-id="attack"]');
    attackChip.click();
    savedNotes = JSON.parse(sharedStorage.get("msl_v254_user_notes") || "{}");
    assert.equal(savedNotes[propId].decision, "attack", "Decision chip click must immediately save");

    const nextDateInput = doc.getElementById("modal-next-date");
    nextDateInput.value = "2027-01-15";
    nextDateInput.dispatchEvent({ type: "change", bubbles: true });
    savedNotes = JSON.parse(sharedStorage.get("msl_v254_user_notes") || "{}");
    assert.equal(savedNotes[propId].nextDate, "2027-01-15", "Next date change must immediately save");

    // C-3: Memo textarea 300ms debounce
    const memoTextarea = doc.getElementById("modal-memo-text");
    memoTextarea.value = "デバウンス確認メモ";
    memoTextarea.dispatchEvent({ type: "input", bubbles: true });
    assert.equal(doc.getElementById("modal-autosave-status").textContent, "保存中...", "Should show saving indicator during debounce");
    await new Promise((r) => setTimeout(r, 360));
    savedNotes = JSON.parse(sharedStorage.get("msl_v254_user_notes") || "{}");
    assert.equal(savedNotes[propId].memo, "デバウンス確認メモ", "Memo textarea must auto-save after 300ms debounce");
    assert.match(doc.getElementById("modal-autosave-status").textContent, /^保存済み \d{2}:\d{2}$/);

    // C-3: pagehide immediate flush before 300ms expires
    memoTextarea.value = "pagehide直前メモ";
    memoTextarea.dispatchEvent({ type: "input", bubbles: true });
    app.win.dispatchEvent({ type: "pagehide" });
    savedNotes = JSON.parse(sharedStorage.get("msl_v254_user_notes") || "{}");
    assert.equal(savedNotes[propId].memo, "pagehide直前メモ", "pagehide must flush pending memo immediately");

    // C-3: visibilitychange (hidden) immediate flush before 300ms expires
    memoTextarea.value = "visibilitychange直前メモ";
    memoTextarea.dispatchEvent({ type: "input", bubbles: true });
    doc.visibilityState = "hidden";
    doc.dispatchEvent({ type: "visibilitychange" });
    doc.visibilityState = "visible";
    savedNotes = JSON.parse(sharedStorage.get("msl_v254_user_notes") || "{}");
    assert.equal(savedNotes[propId].memo, "visibilitychange直前メモ", "visibilitychange(hidden) must flush pending memo immediately");

    // C-3 & C-6: Nested modal footer left button becomes '← 仮説へ戻る' + pushState({modal: 2})
    const openNestedBidBtn = doc.querySelector("#modal-evidence-section [data-modal-open-bid]") ||
      doc.querySelector("#modal-evidence-section [data-modal-open-council]");
    assert.ok(openNestedBidBtn, "Proposal should have at least one bid or council evidence modal button");
    openNestedBidBtn.click();
    await app.flushMicrotasks();

    assert.equal(app.win.history.state.modal, 2, "Opening nested modal should pushState with modal: 2");
    const footerBackBtn = doc.getElementById("btn-modal-footer-back");
    assert.ok(footerBackBtn, "Nested modal footer left button should be back button");
    assert.equal(footerBackBtn.textContent, "← 仮説へ戻る", "Nested modal footer left label should be '← 仮説へ戻る'");

    // Clicking footer left back button returns 1 layer to proposal modal with memo intact & syncs history
    footerBackBtn.click();
    await app.flushMicrotasks();
    assert.equal(app.win.history.state.modal, 1, "Footer back click should sync history back to modal: 1");
    assert.equal(doc.getElementById("app-modal").classList.contains("hidden"), false, "Modal must remain open after 1-layer footer back");
    assert.equal(doc.getElementById("modal-memo-text").value, "visibilitychange直前メモ", "Footer back must return to proposal modal with memo intact");

    // Re-open nested modal and test browser back swipe (popstate) from depth 2 -> depth 1
    const openNestedBtn2 = doc.querySelector("#modal-evidence-section [data-modal-open-bid]") ||
      doc.querySelector("#modal-evidence-section [data-modal-open-council]");
    openNestedBtn2.click();
    await app.flushMicrotasks();
    assert.equal(app.win.history.state.modal, 2, "Re-opening nested modal should pushState with modal: 2");

    app.win.history.back();
    await app.flushMicrotasks();
    assert.equal(app.win.history.state.modal, 1, "Back from depth 2 should land at modal: 1");
    assert.equal(doc.getElementById("app-modal").classList.contains("hidden"), false, "Modal must remain open at depth 1");
    assert.equal(doc.getElementById("modal-memo-text").value, "visibilitychange直前メモ", "Returning to proposal modal must preserve memo");

    // Type one more edit right before back swipe to verify C-3 + C-6 combined (zero memo loss on back swipe)
    const memoBeforeSwipe = doc.getElementById("modal-memo-text");
    memoBeforeSwipe.value = "スワイプ戻り直前メモ";
    memoBeforeSwipe.dispatchEvent({ type: "input", bubbles: true });

    // C-6: Browser back swipe (popstate) from depth 1 -> depth 0 closes modal without leaving #city/<detailCityId>
    app.win.history.back();
    await app.flushMicrotasks();
    assert.equal(doc.getElementById("app-modal").classList.contains("hidden"), true, "popstate to modal:0 must close modal");
    assert.equal(app.win.location.hash, `#city/${detailCityId}`, `Closing modal via popstate must NOT navigate away from #city/${detailCityId}`);
    savedNotes = JSON.parse(sharedStorage.get("msl_v254_user_notes") || "{}");
    assert.equal(savedNotes[propId].memo, "スワイプ戻り直前メモ", "Back swipe must flush pending memo before closing");

    console.log("PASS [C-3 & C-6]: Autosave (immediate + 300ms + pagehide), nested footer back, popstate 2->1->0 without memo loss");

    // -----------------------------------------------------------------------
    // C-3 + C-1: Reload simulation (fresh harness with same localStorage)
    // -----------------------------------------------------------------------
    const reloaded = createAppHarness({ storageMap: sharedStorage });
    try {
      await reloaded.flushMicrotasks();
      const detailHomeCard = reloaded.doc.querySelector(`[data-city-card="${detailCityId}"]`);
      assert.ok(detailHomeCard.textContent.includes("次回確認: 2027-01-15"), "Home city card must display saved nextDate after reload");

      reloaded.doc.querySelector(`[data-open-city="${detailCityId}"]`).click();
      await reloaded.flushMicrotasks();
      reloaded.doc.querySelector(`[data-open-proposal="${propId}"]`).click();
      await reloaded.flushMicrotasks();
      assert.equal(reloaded.doc.getElementById("modal-memo-text").value, "スワイプ戻り直前メモ", "Memo must persist across reload");
      assert.equal(reloaded.doc.getElementById("modal-next-date").value, "2027-01-15", "nextDate must persist across reload");
      assert.equal(
        reloaded.doc.querySelector('#modal-decision-chips [data-dec-id="attack"]').getAttribute("aria-pressed"),
        "true",
        "Decision chip must persist across reload"
      );
      assert.equal(
        reloaded.doc.querySelector('#modal-check-questions input[type="checkbox"]').checked,
        true,
        "Checkbox must persist across reload"
      );
      console.log("PASS [C-3 Reload]: Memo, checkbox, decision chip, nextDate persist across reload & show on Home card");
    } finally {
      reloaded.cleanup();
    }

    // -----------------------------------------------------------------------
    // C-4 UI: Offline banner & Save all 9 cities offline button
    // -----------------------------------------------------------------------
    const offlineBanner = doc.getElementById("offline-banner");
    assert.equal(offlineBanner.classList.contains("hidden"), true, "Offline banner hidden while online");

    app.setOnline(false);
    assert.equal(offlineBanner.classList.contains("hidden"), false, "Offline banner must be visible when offline");

    app.setOnline(true);
    assert.equal(offlineBanner.classList.contains("hidden"), true, "Offline banner must hide when back online");

    // Initial offline boot test
    const htmlSrc = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
    assert.ok(!htmlSrc.includes('src="assets/app-export.js"'), "index.html must not eagerly load assets/app-export.js");
    assert.ok(!htmlSrc.includes('id="home-status-legend"'), "index.html must remove dead #home-status-legend");
    assert.ok(!htmlSrc.includes('id="home-layers-strip"'), "index.html must remove dead #home-layers-strip");
    assert.equal(app.win.PublicEyeExport, undefined, "PublicEyeExport must NOT be loaded at initial boot");
    assert.ok(
      !app.fetchCalls.some((u) => String(u).includes("state/collection-ledger.json")),
      "collection-ledger.json must NOT be fetched during initial boot on #home"
    );
    assert.ok(
      !app.fetchCalls.some((u) => /data\/bids\/(?!index\.json)[a-z]+\.json/.test(String(u))),
      "Per-city bid detail JSONs must NOT be fetched during initial boot"
    );

    const offlineBoot = createAppHarness({ storageMap: new Map(), online: false, failFetchWhenOffline: true });
    try {
      assert.equal(offlineBoot.doc.getElementById("offline-banner").classList.contains("hidden"), false, "Offline banner must appear immediately when launched offline");
    } finally {
      offlineBoot.cleanup();
    }

    // Save all 9 cities offline button (maintenance page only; removed from home)
    doc.querySelector('[data-tab="home"]').click();
    await app.flushMicrotasks();
    assert.equal(doc.getElementById("home-offline-strip"), null, "Home must not have #home-offline-strip");
    assert.equal(doc.getElementById("home-offline-status"), null, "Home must not have #home-offline-status");
    assert.equal(doc.getElementById("btn-home-offline-save"), null, "Home must not have #btn-home-offline-save");
    assert.equal(doc.querySelector("#view-home [data-offline-save-all]"), null, "Home must not contain any offline save all button");
    assert.equal(doc.querySelectorAll("[data-offline-save-all]").length, 1, "Only the maintenance offline save button should exist");

    doc.querySelector('[data-tab="maintenance"]').click();
    await app.flushMicrotasks();
    const saveAllBtn = doc.getElementById("btn-maint-offline-save");
    const metaCityCount = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config/app-meta.json"), "utf8")).cities.length;
    assert.ok(saveAllBtn, "Maintenance page should have offline save all button");
    assert.match(saveAllBtn.textContent, new RegExp(`^全${metaCityCount}自治体をオフライン保存（約\\d+(?:\\.\\d+)?MB）$`));
    saveAllBtn.click();
    await app.flushMicrotasks(40);
    const maintBadge = doc.getElementById("maint-offline-badge");
    assert.ok(maintBadge.textContent.includes(`保存済み (${metaCityCount}/${metaCityCount})`), `Maintenance badge should show all ${metaCityCount} cities saved`);
    assert.equal(maintBadge.classList.contains("meta-pill-ok"), true, "Maintenance badge should have meta-pill-ok class");
    assert.ok(doc.getElementById("maint-offline-status").textContent.includes(`全${metaCityCount}自治体の議会詳細・入札詳細を保存済み`), `Maintenance status should show all ${metaCityCount} cities saved`);
    const savedSettings = JSON.parse(sharedStorage.get("msl_v254_settings") || "{}");
    assert.equal(savedSettings.offlineCache.cities.length, metaCityCount, `Offline saved metadata should persist ${metaCityCount} cities in msl_v254_settings`);
    for (const c of councilIndexJson.cities) {
      assert.ok(
        app.fetchCalls.some((u) => String(u).includes(`data/bids/${c.cityId}.json`)),
        `Offline save all must fetch data/bids/${c.cityId}.json`
      );
    }
    assert.ok(
      app.fetchCalls.some((u) => String(u).includes("config/product-keywords.json")),
      "Offline save all must fetch config/product-keywords.json for SW caching"
    );
    assert.ok(
      app.fetchCalls.some((u) => String(u).includes("state/collection-ledger.json")),
      "Maintenance tab / offline save must fetch state/collection-ledger.json"
    );
    console.log("PASS [C-4 UI]: Persistent offline banner (toggle + cold offline boot), removed from Home & Save all 9 cities on Maintenance");

    // -----------------------------------------------------------------------
    // C-5: Import protection (reject invalid/empty, confirm UI merge/overwrite, 1-gen snapshot + 30s Undo)
    // -----------------------------------------------------------------------
    doc.querySelector('[data-tab="maintenance"]').click();
    await app.flushMicrotasks();

    const importInput = doc.getElementById("input-notes-import");
    const sendFile = (name, content) => {
      importInput.dispatchEvent({
        type: "change",
        bubbles: true,
        target: { files: [{ name, _content: content }], value: name }
      });
    };

    // Invalid & empty files rejected without altering notes
    const beforeNotesSnapshot = sharedStorage.get("msl_v254_user_notes");
    for (const bad of ["", "{}", "[]", "{invalid", JSON.stringify({ version: "3.0", layers: {} })]) {
      sendFile("bad.json", bad);
      assert.equal(doc.getElementById("notes-import-error").classList.contains("hidden"), false, "Invalid/empty JSON must show error");
      assert.equal(doc.getElementById("notes-import-confirm").classList.contains("hidden"), true, "Invalid/empty JSON must not open confirm UI");
      assert.equal(sharedStorage.get("msl_v254_user_notes"), beforeNotesSnapshot, "Invalid/empty JSON must not modify existing notes");
    }

    // Valid import file shows confirmation UI first (does NOT overwrite immediately)
    const incomingPayload = {
      kasukabe_2027_infra: {
        decision: "nurture",
        memo: "インポート案件A",
        nextDate: "2027-02-01",
        checked: [0],
        updatedAt: "2026-12-29T00:00:00.000Z"
      },
      iruma_master_plan: {
        decision: "watch",
        memo: "インポート案件B",
        nextDate: "",
        checked: [],
        updatedAt: "2026-12-29T00:00:00.000Z"
      }
    };
    sendFile("backup.json", JSON.stringify(incomingPayload));
    const confirmBox = doc.getElementById("notes-import-confirm");
    assert.equal(confirmBox.classList.contains("hidden"), false, "Valid JSON must show confirmation UI");
    assert.ok(confirmBox.textContent.includes("現在 1件 → ファイル 2件"), "Confirm UI must show '現在 N件 → ファイル M件'");
    assert.equal(sharedStorage.get("msl_v254_user_notes"), beforeNotesSnapshot, "Notes must NOT be modified before confirmation");

    // Execute MERGE (default radio) -> 1 existing + 2 new = 3 notes
    doc.getElementById("btn-notes-import-exec").click();
    let afterMerge = JSON.parse(sharedStorage.get("msl_v254_user_notes"));
    assert.equal(Object.keys(afterMerge).length, 3, "Merge should keep existing note and add 2 incoming notes");
    assert.ok(afterMerge[propId] && afterMerge.kasukabe_2027_infra && afterMerge.iruma_master_plan);

    // Check 30s Undo toast duration and Undo button
    assert.ok(app.recordedTimeouts.includes(30000), "Import Undo toast must have 30000ms duration");
    const toastUndoBtn = doc.getElementById("btn-toast-undo");
    assert.ok(toastUndoBtn, "Undo button must appear in toast after import");
    toastUndoBtn.click();

    const afterUndoMerge = JSON.parse(sharedStorage.get("msl_v254_user_notes"));
    assert.deepEqual(Object.keys(afterUndoMerge), [propId], "Undo from toast must restore exact pre-import notes");

    // Test OVERWRITE + Undo from Maintenance snapshot box
    sendFile("backup.json", JSON.stringify(incomingPayload));
    const overwriteRadio = doc.querySelector('input[name="notes-import-mode"][value="overwrite"]');
    overwriteRadio.click();
    doc.getElementById("btn-notes-import-exec").click();
    const afterOverwrite = JSON.parse(sharedStorage.get("msl_v254_user_notes"));
    assert.equal(Object.keys(afterOverwrite).length, 2, "Overwrite should replace notes with 2 file entries");
    assert.equal(afterOverwrite[propId], undefined, "Overwrite should replace previous note");

    const maintUndoBtn = doc.getElementById("btn-notes-import-undo");
    assert.ok(maintUndoBtn, "Maintenance view must also show 1-gen snapshot Undo button");
    maintUndoBtn.click();
    const afterUndoOverwrite = JSON.parse(sharedStorage.get("msl_v254_user_notes"));
    assert.deepEqual(Object.keys(afterUndoOverwrite), [propId], "Snapshot Undo must restore pre-overwrite notes");

    console.log("PASS [C-5]: Invalid/empty JSON rejected, Confirm UI (N->M, merge/overwrite), 1-gen snapshot & 30s Undo");

    // -----------------------------------------------------------------------
    // Now-roadmap checks: internal notes folded, Japanese headings, council badge specificity
    // -----------------------------------------------------------------------
    // 1. City detail plan/mayorPolicy verificationNote folded & initially closed
    doc.querySelector('[data-tab="home"]').click();
    await app.flushMicrotasks();
    doc.querySelector('[data-open-city="kasukabe"]').click();
    await app.flushMicrotasks();
    const cityPlanNoteDisclosures = doc.querySelectorAll("#city-plan-budget-accordion details.verification-note-disclosure");
    assert.ok(cityPlanNoteDisclosures.length > 0, "City detail plan/policy verificationNote must be folded in details.verification-note-disclosure");
    for (const d of cityPlanNoteDisclosures) {
      assert.equal(d.open, false, "City detail verification note disclosures must be initially closed");
    }

    // 2. Proposal modal: Japanese headings + internalNote folded & initially closed
    const propWithNoteAndBudget = proposalsJson.items.find(
      (p) => p.cityId === firstCityId && String(p.internalNote || "").trim().length >= 8 && Array.isArray(p.evidenceRefs?.budgets) && p.evidenceRefs.budgets.length > 0
    ) || proposalsJson.items.find(
      (p) => String(p.internalNote || "").trim().length >= 8 && Array.isArray(p.evidenceRefs?.budgets) && p.evidenceRefs.budgets.length > 0
    );
    assert.ok(propWithNoteAndBudget, "Expected at least one proposal with internalNote and budget evidenceRef");
    if (propWithNoteAndBudget.cityId !== firstCityId) {
      doc.querySelector('[data-tab="home"]').click();
      await app.flushMicrotasks();
      doc.querySelector(`[data-open-city="${propWithNoteAndBudget.cityId}"]`).click();
      await app.flushMicrotasks();
    }
    doc.querySelector(`[data-open-proposal="${propWithNoteAndBudget.id}"]`).click();
    await app.flushMicrotasks();
    const propModalText = doc.getElementById("modal-body").textContent;
    assert.ok(!propModalText.includes("whyNow"), "Proposal modal must not show English label whyNow");
    assert.ok(!propModalText.includes("policyBasis"), "Proposal modal must not show English label policyBasis");
    assert.ok(!propModalText.includes("unknowns"), "Proposal modal must not show English label unknowns");
    assert.ok(!propModalText.includes("データ検証注記（内部メモ）"), "Proposal modal must use '補足注記（データ確認メモ）' instead of '内部メモ'");
    const propInternalNotes = doc.querySelectorAll("#modal-why-now-section details.verification-note-disclosure");
    assert.equal(propInternalNotes.length, 1, `${propWithNoteAndBudget.id} modal must render internalNote inside folded disclosure`);
    assert.equal(propInternalNotes[0].open, false, "internalNote disclosure must be initially closed");
    const noteSnippet = propWithNoteAndBudget.internalNote.trim().slice(0, 12);
    assert.ok(propInternalNotes[0].textContent.includes(noteSnippet), "internalNote disclosure should hold the moved note text");
    // Budget disclosure renders city budget list badge + linked budget items with PDF link
    const budgetEvDisc = doc.querySelector('#modal-evidence-section [data-evidence-category="budgets"]');
    assert.ok(budgetEvDisc, "Proposal modal should have budgets evidence disclosure");
    assert.ok(budgetEvDisc.textContent.includes("一覧"), "Budget officialUrl in proposal modal must be badged as '一覧'");
    assert.ok(budgetEvDisc.textContent.includes("関連する予算事業明細"), "Proposal modal should render matching budget items");
    // Close modal cleanly via popstate
    app.win.history.back();
    await app.flushMicrotasks();

    // 3. Bid modal: Japanese headings + lazy-loaded participants & verificationNote folded & initially closed
    doc.querySelector('[data-tab="bids"]').click();
    await app.flushMicrotasks();
    const bidBtnWithNote = doc.querySelector('#bids-list [data-open-bid]');
    assert.ok(bidBtnWithNote, "Should find bid detail button");
    bidBtnWithNote.click();
    await app.flushMicrotasks(12);
    const bidModalText = doc.getElementById("modal-body").textContent;
    assert.ok(!bidModalText.includes("RecordKey"), "Bid modal must not show English label RecordKey");
    assert.ok(!bidModalText.includes("priceBasis"), "Bid modal must not show English label priceBasis");
    assert.ok(bidModalText.includes("応札参加者"), "Bid modal must display lazy-loaded participants section");
    const bidNoteDisclosures = doc.querySelectorAll("#modal-body details.verification-note-disclosure");
    assert.ok(bidNoteDisclosures.length >= 1, "Bid modal must expand lazy-loaded verificationNote disclosure");
    for (const d of bidNoteDisclosures) {
      assert.equal(d.open, false, "Bid modal verification note disclosures must be initially closed");
    }
    app.win.history.back();
    await app.flushMicrotasks();

    // 4. Council detail modal: Japanese headings + strict '直リンク' badge whitelist + delta merge
    const ageoData = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/council/ageo.json"), "utf8"));
    const ageoMinute = ageoData.items.find((i) => i.officialUrl.includes("ssp.kaigiroku.net") && i.officialUrl.includes("SpMinuteView.html"));
    const sayamaData = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/council/sayama.json"), "utf8"));
    const sayamaView = sayamaData.items.find((i) => i.officialUrl.includes("g07_ShitsumonView.asp"));
    const irumaData = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/council/iruma.json"), "utf8"));
    const irumaDirect = irumaData.items.find((i) => i.officialUrl.includes("voiweb.exe") && i.officialUrl.includes("ACT=200"));
    const hannoData = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/council/hanno.json"), "utf8"));
    const hannoPdf = hannoData.items.find((i) => i.officialUrl.includes("0812situmon.pdf"));
    const hidakaData = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/council/hidaka.json"), "utf8"));
    const hidaka12 = councilIndexJson.items.find((i) => i.cityId === "hidaka" && i.sessionKey === "2026-12");
    assert.ok(hidaka12, "Expected hidaka 2026-12 record in council/index.json");

    // Verify committed per-city council JSONs use delta format without duplicated index fields
    for (const cData of [ageoData, sayamaData, irumaData, hannoData, hidakaData]) {
      assert.equal(cData.schemaVersion, 2, `${cData.cityId} council detail must be schemaVersion 2`);
      assert.equal(cData.format, "delta", `${cData.cityId} council detail must be format 'delta'`);
      for (const it of cData.items) {
        for (const dupKey of ["cityId", "meetingDate", "session", "sessionKey", "theme", "questionSummary", "answerSummary", "progress", "progressBucket", "pascoFields", "status", "closed"]) {
          assert.equal(Object.prototype.hasOwnProperty.call(it, dupKey), false, `${cData.cityId}/${it.id} must not duplicate ${dupKey}`);
        }
      }
    }

    async function checkCouncilModalBadge(cityId, itemId, expectedCls, expectedLabel) {
      doc.querySelector('[data-tab="council"]').click();
      await app.flushMicrotasks();
      const citySel = doc.getElementById("council-city");
      citySel.value = cityId;
      citySel.dispatchEvent({ type: "change", bubbles: true });
      await app.flushMicrotasks();
      // Reset query/presets if needed via selecting direct card button if visible, else fetch through proposal/city?
      const qEl = doc.getElementById("council-q");
      qEl.value = "";
      doc.getElementById("council-session").value = "";
      doc.getElementById("council-status").value = "";
      doc.getElementById("council-field").value = "";
      doc.getElementById("council-progress").value = "";
      doc.getElementById("council-filter-form").dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
      await app.flushMicrotasks();
      let btn = doc.querySelector(`[data-open-council="${itemId}"]`);
      let tries = 0;
      while (!btn && tries < 6) {
        const more = doc.getElementById("btn-council-more");
        if (!more || doc.getElementById("council-more-wrap").classList.contains("hidden")) break;
        more.click();
        await app.flushMicrotasks();
        btn = doc.querySelector(`[data-open-council="${itemId}"]`);
        tries += 1;
      }
      assert.ok(btn, `Should find council card button for ${itemId}`);
      btn.click();
      await app.flushMicrotasks(12);
      const modalText = doc.getElementById("modal-body").textContent;
      for (const eng of ["answererRole", "stance", "sourceTitle", "retrievedAt", "unknowns"]) {
        assert.ok(!modalText.includes(eng), `Council modal (${itemId}) must not show English label ${eng}`);
      }
      const badge = doc.querySelector(`#modal-body .source-link-wrap .badge`);
      assert.ok(badge, `Council modal (${itemId}) must render specificity badge`);
      assert.equal(badge.classList.contains(expectedCls), true, `Expected ${expectedCls} for ${itemId}, got ${badge.className}`);
      assert.equal(badge.textContent, expectedLabel, `Expected badge label ${expectedLabel} for ${itemId}, got ${badge.textContent}`);
      // Verify merged index + delta fields are both rendered in the modal
      const idxRec = councilIndexJson.items.find((i) => i.id === itemId);
      const modalTitle = doc.getElementById("modal-title").textContent;
      if (idxRec && idxRec.theme) assert.ok(modalTitle.includes(idxRec.theme), `Modal title missing merged theme for ${itemId}`);
      if (idxRec && idxRec.questionSummary) assert.ok(modalText.includes(idxRec.questionSummary), `Modal missing merged questionSummary for ${itemId}`);
      if (idxRec && idxRec.answerSummary) assert.ok(modalText.includes(idxRec.answerSummary), `Modal missing merged answerSummary for ${itemId}`);
      assert.ok(modalText.includes("答弁者"), `Modal missing delta section 答弁者 for ${itemId}`);
      assert.ok(modalText.includes("市の姿勢"), `Modal missing delta section 市の姿勢 for ${itemId}`);
      assert.ok(modalText.includes("確認済み事実"), `Modal missing delta section 確認済み事実 for ${itemId}`);
      app.win.history.back();
      await app.flushMicrotasks();
    }

    await checkCouncilModalBadge("ageo", ageoMinute.id, "badge-spec-direct", "直リンク");
    await checkCouncilModalBadge("sayama", sayamaView.id, "badge-spec-list", "一覧");
    await checkCouncilModalBadge("iruma", irumaDirect.id, "badge-spec-direct", "直リンク");
    await checkCouncilModalBadge("hanno", hannoPdf.id, "badge-spec-list", "一覧");
    await checkCouncilModalBadge("hidaka", hidaka12.id, "badge-spec-list", "一覧");
    console.log("PASS [Now-roadmap]: Folded verification/internal notes, Japanese headings, strict council '直リンク' badge");

    // -----------------------------------------------------------------------
    // P0 UI fixes: budget specificity table & self-diagnostics warn badge label
    // -----------------------------------------------------------------------
    doc.querySelector('[data-tab="maintenance"]').click();
    await app.flushMicrotasks();
    const specRows = doc.querySelectorAll("#maint-specificity-table tbody tr");
    const budgetRow = specRows.find((tr) => tr.textContent.includes("予算"));
    assert.ok(budgetRow, "Maintenance specificity table should include budget row");
    assert.ok(!budgetRow.textContent.includes("予算原典URL未整備"), "Budget row must not show stale '予算原典URL未整備'");
    const budgetTotal = budgetsData.items.length;
    const budgetOfficialCount = budgetsData.items.filter((b) => Boolean(b.officialUrl)).length;
    assert.ok(budgetRow.textContent.includes(`公式URL登録 ${budgetOfficialCount}/${budgetTotal}自治体`), "Budget row must show dynamic official URL count");
    assert.ok(budgetRow.textContent.includes("直リンクPDF"), "Budget row must show direct PDF count");
    assert.ok(budgetRow.textContent.includes("事業明細"), "Budget row must show budget item count");
    const budgetCells = budgetRow.querySelectorAll("td").map((td) => td.textContent.trim());
    // columns: label, total, direct, list, portal, none, directRate, note
    assert.equal(budgetCells[2], "0", "Budget officialUrl list pages must not be miscounted as direct");
    assert.equal(budgetCells[3], String(budgetOfficialCount), "Budget officialUrls are classified as list via sources[].specificity");

    const skewHarness = createAppHarness({
      storageMap: new Map(),
      overrideJson: {
        "data/proposals.json": (d) => { d.updatedAt = "2026-12-20"; }
      }
    });
    try {
      await skewHarness.flushMicrotasks();
      skewHarness.doc.querySelector('[data-tab="maintenance"]').click();
      await skewHarness.flushMicrotasks();
      skewHarness.doc.getElementById("btn-run-diag").click();
      await skewHarness.flushMicrotasks();
      const diagItems = skewHarness.doc.querySelectorAll("#maint-diag-results .diag-item");
      const diag3 = diagItems.find((el) => el.textContent.includes("3. 出典URL有無"));
      const diag5 = diagItems.find((el) => el.textContent.includes("5. 営業仮説 evidenceRefs 整合性"));
      assert.ok(diag3 && diag3.textContent.includes("一部未取得"), "Check 3 warn label should remain '一部未取得'");
      assert.ok(diag5 && diag5.textContent.includes("要確認 (WARN)"), "Check 5 warn label must be '要確認 (WARN)'");
      assert.ok(!diag5.textContent.includes("一部未取得"), "Check 5 must not mislabel date skew warn as '一部未取得'");
    } finally {
      skewHarness.cleanup();
    }
    console.log("PASS [P0 UI]: Budget row dynamic URL/PDF/items counts + list=9, diag warn label '要確認 (WARN)'");

    // -----------------------------------------------------------------------
    // Major/Minor UI fixes: budget sources/items, amountBasis, contractStatus, exception Japanese labels
    // -----------------------------------------------------------------------
    doc.querySelector('[data-tab="home"]').click();
    await app.flushMicrotasks();
    doc.querySelector('[data-open-city="kasukabe"]').click();
    await app.flushMicrotasks();
    const cityBudgetBlock = doc.querySelector("#city-plan-budget-accordion .city-budget-subblock");
    assert.ok(cityBudgetBlock, "City detail should render budget block");
    assert.ok(cityBudgetBlock.textContent.includes("公式予算ページ"), "City detail should render budget officialUrl link");
    assert.ok(cityBudgetBlock.textContent.includes("主要事業明細"), "City detail should render budget items");
    assert.ok(cityBudgetBlock.textContent.includes("公式予算資料PDF・関連ページ"), "City detail should render budget sources");
    assert.ok(cityBudgetBlock.textContent.includes("一覧"), "City detail budget officialUrl should be badged as '一覧'");

    doc.querySelector('[data-tab="bids"]').click();
    await app.flushMicrotasks();
    const bidExText = doc.getElementById("bids-exceptions-box").textContent;
    assert.ok(!bidExText.includes("(UNKNOWN)"), "Bids exceptions must not expose raw '(UNKNOWN)'");
    assert.ok(!bidExText.includes("(DELETED)"), "Bids exceptions must not expose raw '(DELETED)'");

    const bidsListText = doc.getElementById("bids-list").textContent;
    const abLabels = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config/app-meta.json"), "utf8")).amountBasisLabels;
    const nonTotalAbLabels = ["monthly", "unit", "unknown"].map((k) => abLabels[k]).filter(Boolean);
    assert.ok(
      nonTotalAbLabels.some((lbl) => bidsListText.includes(lbl)),
      `Bids list should display non-total amountBasis warning tags (${nonTotalAbLabels.join(" / ")})`
    );

    // Search for a bid with CONTRACT_AMOUNT_RECORDED status dynamically
    const contractBid = bidsJson.items.find((b) => b.contractStatus === "CONTRACT_AMOUNT_RECORDED" && b.directLinkStatus === "direct_pdf_verified")
      || bidsJson.items.find((b) => b.contractStatus === "CONTRACT_AMOUNT_RECORDED");
    if (contractBid) {
      const bidQ = doc.getElementById("bid-q");
      bidQ.value = contractBid.controlNo;
      doc.getElementById("bid-filter-form").dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
      await app.flushMicrotasks();
      const contractBidBtn = doc.querySelector('#bids-list [data-open-bid]');
      assert.ok(contractBidBtn, `Should find contract bid ${contractBid.controlNo}`);
      const contractCardText = doc.getElementById("bids-list").textContent;
      if (contractBid.directLinkStatus === "direct_pdf_verified" || contractBid.directLinkStatus === "direct_page_verified") {
        assert.ok(contractCardText.includes("直リンク"), "Direct contract bid result should classify as '直リンク'");
      }
      assert.ok(contractCardText.includes("調書に契約番号・契約金額記載あり"), "Contract bid should render CONTRACT_AMOUNT_RECORDED Japanese text");
      bidQ.value = "";
      doc.getElementById("bid-filter-form").dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
      await app.flushMicrotasks();
    }
    if (bidsJson.items.length > 50) {
      const initialBidCards = doc.querySelectorAll("#bids-list .item-card");
      assert.equal(initialBidCards.length, 50, "Bids tab should initially paginate to 50 cards");
      const bidsMoreWrap = doc.getElementById("bids-more-wrap");
      const bidsMoreBtn = doc.getElementById("btn-bids-more");
      assert.ok(bidsMoreWrap && !bidsMoreWrap.classList.contains("hidden"), "#bids-more-wrap must be visible when >50 bids");
      assert.ok(bidsMoreBtn && bidsMoreBtn.textContent.includes("もっと見る"), "#btn-bids-more must show Japanese load-more label");
      bidsMoreBtn.click();
      await app.flushMicrotasks();
      assert.equal(
        doc.querySelectorAll("#bids-list .item-card").length,
        Math.min(100, bidsJson.items.length),
        "Clicking #btn-bids-more must expand rendered bid cards to 100"
      );
    }
    console.log("PASS [Major/Minor UI]: Budget sources/items, amountBasis tags, CONTRACT_AMOUNT_RECORDED, Japanese exception status");

    // -----------------------------------------------------------------------
    // Copilot Markdown Export (Maintenance + Proposals, Blob DL + Clipboard, Public-only)
    // -----------------------------------------------------------------------
    doc.querySelector('[data-tab="maintenance"]').click();
    await app.flushMicrotasks();
    const maintCopilotSection = doc.getElementById("maint-copilot-export");
    assert.ok(maintCopilotSection, "Maintenance view must include #maint-copilot-export");
    assert.ok(
      maintCopilotSection.classList.contains("copilot-export-compact"),
      "#maint-copilot-export must have .copilot-export-compact class"
    );
    assert.equal(
      doc.getElementById("maint-copilot-title").textContent.trim(),
      "Copilot用MD出力",
      "#maint-copilot-title must be compact heading 'Copilot用MD出力'"
    );
    const maintCopilotText = maintCopilotSection.textContent;
    assert.ok(
      !maintCopilotText.includes("仮説（30秒サマリ"),
      "Removed verbose description must not remain in #maint-copilot-export"
    );
    assert.ok(
      !maintCopilotText.includes("社内Copilotで社内商材情報と掛け合わせるMarkdownとして出力します"),
      "Removed verbose description must not remain in #maint-copilot-export"
    );
    const appCssText = fs.readFileSync(path.join(REPO_ROOT, "assets/app.css"), "utf8");
    const compactCssIdx = appCssText.indexOf(".panel-block.copilot-export-compact");
    assert.ok(compactCssIdx >= 0, "assets/app.css must define .panel-block.copilot-export-compact");
    const compactCssSlice = appCssText.slice(compactCssIdx);
    assert.ok(
      compactCssSlice.includes("grid-template-columns: repeat(2, minmax(0, 1fr))"),
      "Compact Copilot actions must use 2-column grid on mobile"
    );
    assert.ok(
      compactCssSlice.includes("min-height: 44px"),
      "Compact Copilot controls must enforce >=44px tap targets"
    );
    assert.ok(
      compactCssSlice.includes(".copilot-export-compact .copilot-export-status:empty"),
      "Compact Copilot empty status must be hidden"
    );
    const copilotCitySel = doc.getElementById("copilot-export-city");
    assert.ok(copilotCitySel, "Maintenance view must include #copilot-export-city");
    const copilotOpts = copilotCitySel.querySelectorAll("option");
    assert.equal(copilotOpts.length, councilIndexJson.cities.length + 1, "Copilot city selector must list all + every municipality");

    // All cities download (Blob)
    copilotCitySel.value = "";
    const beforeDlCount = app.downloads.length;
    doc.getElementById("btn-copilot-dl-md").click();
    await app.flushMicrotasks(15);
    assert.equal(app.downloads.length, beforeDlCount + 1, "All-cities MD download should trigger Blob download");
    const allDl = app.downloads[app.downloads.length - 1];
    assert.match(allDl.filename, /^copilot_brief_all_\d{4}-\d{2}-\d{2}\.md$/);
    assert.ok(allDl.type.includes("text/markdown"), `Expected text/markdown MIME, got ${allDl.type}`);

    const propCount = proposalsJson.items.length;
    for (const p of proposalsJson.items) {
      assert.ok(allDl.content.includes("`" + p.id + "`"), `Exported MD missing proposal ${p.id}`);
      if (p.internalNote && p.internalNote.length >= 8) {
        assert.ok(!allDl.content.includes(p.internalNote), `Exported MD leaked internalNote for ${p.id}`);
      }
    }
    assert.ok(allDl.content.includes("【既発注分離明示】"), "Exported MD must mark ordered separation");
    assert.equal((allDl.content.match(/###### 【推測・仮説（公開情報からの整理）】/g) || []).length, propCount);
    assert.equal((allDl.content.match(/###### 【事実（根拠原典リンク・公開記録）】/g) || []).length, propCount);
    assert.ok(!allDl.content.includes("スワイプ戻り直前メモ"), "Exported MD must NEVER include localStorage visit notes");
    const appMetaJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config/app-meta.json"), "utf8"));
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.win.APP_META)),
      appMetaJson,
      "window.APP_META must match config/app-meta.json"
    );
    assert.ok(
      app.loadedScripts.includes("assets/app-export.js"),
      "MD export must lazy-load assets/app-export.js"
    );
    assert.equal(typeof app.win.PublicEyeExport?.buildCopilotBriefMarkdown, "function", "window.PublicEyeExport must be loaded after export");
    for (const tok of appMetaJson.forbiddenVisibleTokens) {
      assert.ok(!allDl.content.includes(tok), `Exported MD must not contain forbidden internal token: ${tok}`);
    }
    assert.ok(allDl.content.includes("検討（実施決定ではない）"), "Exported MD must preserve '検討（実施決定ではない）'");

    // Validate all Markdown links in JS output
    const mdLinkRe = /\[([^\]]*)\]\(([^)]+)\)/g;
    let mLink;
    let jsLinkCount = 0;
    while ((mLink = mdLinkRe.exec(allDl.content)) !== null) {
      jsLinkCount += 1;
      assert.match(mLink[2], /^https?:\/\/\S+$/, `Invalid Markdown URL in JS export: ${mLink[2]}`);
    }
    assert.ok(jsLinkCount > 0, `Expected >0 links in full export, got ${jsLinkCount}`);
    for (const line of allDl.content.split("\n")) {
      if (line.includes("**施政方針**:")) {
        assert.ok(!line.includes("#page="), `mayorPolicy must not contain #page=: ${line}`);
      }
    }

    // Per-city copy & download dynamically driven by dataset
    const cityA = councilIndexJson.cities[1].cityId;
    const cityB = councilIndexJson.cities[2].cityId;
    const cityAProps = proposalsJson.items.filter((p) => p.cityId === cityA);
    const cityBProps = proposalsJson.items.filter((p) => p.cityId === cityB);

    copilotCitySel.value = cityA;
    const beforeCopyCount = app.copiedTexts.length;
    doc.getElementById("btn-copilot-copy-md").click();
    await app.flushMicrotasks(12);
    assert.equal(app.copiedTexts.length, beforeCopyCount + 1, `${cityA} MD copy should write to clipboard`);
    const cityACopy = app.copiedTexts[app.copiedTexts.length - 1];
    assert.ok(cityACopy.includes(`${cityNameById.get(cityA)}（${cityA}・${cityAProps.length}仮説）`));
    for (const p of cityAProps) assert.ok(cityACopy.includes("`" + p.id + "`"));
    for (const p of cityBProps) assert.ok(!cityACopy.includes("`" + p.id + "`"));
    assert.ok(!cityACopy.includes("スワイプ戻り直前メモ"));

    copilotCitySel.value = cityB;
    doc.getElementById("btn-copilot-dl-md").click();
    await app.flushMicrotasks(12);
    const cityBDl = app.downloads[app.downloads.length - 1];
    assert.match(cityBDl.filename, new RegExp(`^copilot_brief_${cityB}_\\d{4}-\\d{2}-\\d{2}\\.md$`));
    assert.ok(cityBDl.content.includes(`${cityNameById.get(cityB)}（${cityB}・${cityBProps.length}仮説）`));
    for (const p of cityBProps) assert.ok(cityBDl.content.includes("`" + p.id + "`"));
    for (const p of cityAProps) assert.ok(!cityBDl.content.includes("`" + p.id + "`"));

    // Proposals tab shows compact 1-line link to Maintenance tab (old export bar removed)
    doc.querySelector('[data-tab="proposals"]').click();
    await app.flushMicrotasks();
    assert.equal(doc.getElementById("proposals-copilot-bar"), null, "Old #proposals-copilot-bar must be removed");
    assert.equal(doc.getElementById("prop-copilot-target"), null, "Old #prop-copilot-target must be removed");
    assert.equal(doc.getElementById("btn-prop-copilot-dl"), null, "Old #btn-prop-copilot-dl must be removed");
    assert.equal(doc.getElementById("btn-prop-copilot-copy"), null, "Old #btn-prop-copilot-copy must be removed");
    const propToMaintLink = doc.querySelector("#view-proposals #link-proposals-to-maintenance");
    assert.ok(propToMaintLink, "Proposals tab must show #link-proposals-to-maintenance");
    assert.equal(propToMaintLink.getAttribute("href"), "#maintenance");
    assert.equal(propToMaintLink.textContent.trim(), "Copilot用MD出力は点検タブから →");
    const propLinkCssIdx = appCssText.indexOf(".proposals-copilot-link");
    assert.ok(propLinkCssIdx >= 0, "assets/app.css must define .proposals-copilot-link");
    assert.ok(
      appCssText.slice(propLinkCssIdx, propLinkCssIdx + 300).includes("min-height: 44px"),
      ".proposals-copilot-link must enforce >=44px tap target"
    );
    propToMaintLink.click();
    await app.flushMicrotasks();
    assert.equal(app.win.location.hash, "#maintenance", "Clicking link must navigate to #maintenance");
    assert.equal(doc.getElementById("view-maintenance").classList.contains("hidden"), false, "#view-maintenance must be visible");
    assert.equal(doc.getElementById("view-proposals").classList.contains("hidden"), true, "#view-proposals must be hidden");
    assert.ok(doc.getElementById("maint-copilot-export"), "Maintenance tab must still contain #maint-copilot-export");

    // Parity check between Node CLI output and browser JS output (single source: assets/app-export.js)
    const cliAllMd = execFileSync(process.execPath, ["scripts/export_brief_md.mjs", "--generated-at", "FIXED"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024
    });
    const extractIds = (s) => Array.from(s.matchAll(/^##### \[.*?\] .*?\(`([^`]+)`\)$/gm)).map((m) => m[1]).sort();
    const extractCities = (s) => Array.from(s.matchAll(/^## \d+\. ([^（]+)（([^）]+)）$/gm)).map((m) => `${m[1]}:${m[2]}`);
    const extractSpecTags = (s) => Array.from(s.matchAll(/（(直リンク|一覧|ポータルトップ|URLなし)）/g)).map((m) => m[1]);
    const cliLinkCount = (cliAllMd.match(/\[([^\]]*)\]\(([^)]+)\)/g) || []).length;
    assert.deepEqual(extractIds(allDl.content), extractIds(cliAllMd), "Browser JS and Node CLI exports must contain identical proposal IDs");
    assert.deepEqual(extractCities(allDl.content), extractCities(cliAllMd), "Browser JS and Node CLI exports must contain identical city headings");
    assert.equal(jsLinkCount, cliLinkCount, "Browser JS and Node CLI exports must emit identical Markdown link counts");
    assert.deepEqual(extractSpecTags(allDl.content), extractSpecTags(cliAllMd), "Browser JS and Node CLI exports must emit identical URL specificity labels");
    assert.ok(allDl.content.includes("狙う課題:"), "Browser JS MD export must include targetIssue");
    assert.ok(allDl.content.includes("繋がる商材ID:"), "Browser JS MD export must include productIds");
    assert.ok(allDl.content.includes("深掘り分岐:"), "Browser JS MD export must include followUp");
    assert.ok(cliAllMd.includes("狙う課題:") && cliAllMd.includes("繋がる商材ID:") && cliAllMd.includes("深掘り分岐:"), "Node CLI MD export must include checkQuestion metadata");
    console.log(`PASS [Copilot MD Export]: ${propCount} proposals, ${jsLinkCount} links, ordered separation, no visit-note/internalNote leak, Browser/CLI parity`);

    // Lazy-load failure & retry test for assets/app-export.js
    let failExportScript = true;
    const exportRetryHarness = createAppHarness({
      storageMap: new Map(),
      shouldFailScript: (src) => failExportScript && src === "assets/app-export.js"
    });
    try {
      await exportRetryHarness.flushMicrotasks();
      exportRetryHarness.doc.querySelector('[data-tab="maintenance"]').click();
      await exportRetryHarness.flushMicrotasks();
      exportRetryHarness.doc.getElementById("btn-copilot-dl-md").click();
      await exportRetryHarness.flushMicrotasks(12);
      const stErr = exportRetryHarness.doc.getElementById("copilot-export-status").textContent;
      assert.ok(stErr.includes("失敗"), `Script load failure must report error, got: ${stErr}`);
      assert.equal(exportRetryHarness.doc.getElementById("btn-copilot-dl-md").disabled, false, "Download button must re-enable after failure");
      assert.equal(exportRetryHarness.doc.getElementById("btn-copilot-copy-md").disabled, false, "Copy button must re-enable after failure");

      failExportScript = false;
      const dlBefore = exportRetryHarness.downloads.length;
      exportRetryHarness.doc.getElementById("btn-copilot-dl-md").click();
      await exportRetryHarness.flushMicrotasks(15);
      assert.equal(exportRetryHarness.downloads.length, dlBefore + 1, "Retry after script failure must succeed");
    } finally {
      exportRetryHarness.cleanup();
    }

    // -----------------------------------------------------------------------
    // Product Keywords Ledger on Maintenance tab (dynamic counts & structural checks)
    // -----------------------------------------------------------------------
    const pkJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config/product-keywords.json"), "utf8"));
    const pkTotal = pkJson.items.length;
    const pkCatCount = pkJson.categories.length;
    const pkFocusCount = pkJson.items.filter((it) => it.priority === "重点").length;
    const pkNormalCount = pkJson.items.filter((it) => it.priority === "通常").length;
    const pkExclCount = pkJson.items.filter((it) => it.priority === "対象外").length;
    const pkExpectedEntrySum = pkJson.items.reduce((acc, it) => acc + it.categories.length, 0);

    assert.equal(pkJson.count, pkTotal, "product-keywords.json count must match items.length");
    const pkSection = doc.getElementById("maint-product-keywords");
    assert.ok(pkSection, "Maintenance tab must render #maint-product-keywords");
    assert.equal(doc.getElementById("maint-pk-count").textContent.trim(), `${pkTotal}件`);

    const pkDisclosures = doc.querySelectorAll("#maint-pk-body details.pk-category-disclosure");
    assert.equal(pkDisclosures.length, pkCatCount, "All categories must render as disclosures");
    assert.equal(
      doc.querySelector('#maint-pk-body details.pk-category-disclosure[data-pk-category="参考"]'),
      null,
      "Reference category disclosure must be removed"
    );
    assert.ok(
      doc.getElementById("maint-pk-meta").textContent.includes(`全${pkTotal}件（${pkCatCount}分類`),
      "#maint-pk-meta must show dynamic total and category count"
    );
    assert.ok(
      doc.getElementById("maint-pk-meta").textContent.includes(`重点 ${pkFocusCount}件 / 通常 ${pkNormalCount}件 / 対象外 ${pkExclCount}件`),
      "#maint-pk-meta must show dynamic priority breakdown"
    );
    assert.ok(
      doc.getElementById("maint-pk-result-meta").textContent.includes(`全${pkTotal}件（${pkCatCount}分類`),
      "#maint-pk-result-meta must show dynamic total and category count"
    );
    let pkEntrySum = 0;
    for (const cat of pkJson.categories) {
      const expectedItems = pkJson.items.filter((it) => it.categories.includes(cat));
      const expectedFocusCount = expectedItems.filter((it) => it.priority === "重点").length;
      const disc = pkDisclosures.find((d) => d.getAttribute("data-pk-category") === cat);
      assert.ok(disc, `Missing category disclosure for ${cat}`);
      assert.equal(disc.open, false, `Category disclosure ${cat} must be initially closed`);
      const renderedItems = disc.querySelectorAll("li.pk-item");
      assert.equal(renderedItems.length, expectedItems.length, `Category ${cat} item count mismatch`);
      assert.ok(
        disc.querySelector(".pk-category-count").textContent.trim() === `${expectedItems.length}件`,
        `Category ${cat} count pill mismatch`
      );
      const focusCatBadge = disc.querySelector("[data-pk-cat-focus-count]");
      if (expectedFocusCount > 0) {
        assert.ok(focusCatBadge, `Category ${cat} should show focus count badge`);
        assert.equal(focusCatBadge.getAttribute("data-pk-cat-focus-count"), String(expectedFocusCount));
        assert.equal(focusCatBadge.textContent.trim(), `重点 ${expectedFocusCount}件`);
        assert.ok(renderedItems[0].classList.contains("pk-item-focus"), `Category ${cat} must sort focus items first`);
      } else {
        assert.equal(focusCatBadge, null, `Category ${cat} should not show focus badge when 0`);
      }
      pkEntrySum += renderedItems.length;
    }
    assert.equal(pkEntrySum, pkExpectedEntrySum, "Total category entries must equal sum of item categories");

    // Verify representative official+normal and non-official+focus items dynamically
    const sampleOfficialNormal = pkJson.items.find((it) => it.officialListed && it.priority === "通常");
    assert.ok(sampleOfficialNormal, "Expected at least one officialListed=true normal item");
    const sampleOfficialEl = doc.querySelector(`#maint-pk-body li.pk-item[data-pk-id="${sampleOfficialNormal.id}"]`);
    assert.ok(sampleOfficialEl, `Should render ${sampleOfficialNormal.id}`);
    assert.ok(sampleOfficialEl.textContent.includes(sampleOfficialNormal.name));
    assert.equal(sampleOfficialEl.querySelector("[data-pk-official]").textContent.trim(), "公式掲載");
    assert.equal(sampleOfficialEl.querySelector("[data-pk-official]").getAttribute("data-pk-official"), "true");
    assert.equal(sampleOfficialEl.querySelector("[data-pk-priority]").textContent.trim(), "通常");

    const sampleUnofficialFocus = pkJson.items.find((it) => !it.officialListed && it.priority === "重点");
    assert.ok(sampleUnofficialFocus, "Expected at least one officialListed=false focus item");
    const sampleFocusEl = doc.querySelector(`#maint-pk-body li.pk-item[data-pk-id="${sampleUnofficialFocus.id}"]`);
    assert.ok(sampleFocusEl, `Should render ${sampleUnofficialFocus.id}`);
    assert.ok(sampleFocusEl.textContent.includes(sampleUnofficialFocus.name));
    assert.equal(sampleFocusEl.querySelector("[data-pk-official]").textContent.trim(), "公式未掲載");
    assert.equal(sampleFocusEl.querySelector("[data-pk-official]").getAttribute("data-pk-official"), "false");
    assert.equal(sampleFocusEl.querySelector("[data-pk-priority]").textContent.trim(), "重点");
    assert.ok(sampleFocusEl.classList.contains("pk-item-focus"), "Focus item must have .pk-item-focus class");
    assert.equal(
      sampleFocusEl.querySelector("[data-pk-official-unconfirmed]"),
      null,
      "officialListed=false item must NOT display 公式URL未確認"
    );

    // Official URL link & unconfirmed label checks
    const sampleWithUrl = pkJson.items.find((it) => it.officialListed && typeof it.officialUrl === "string" && it.officialUrl.startsWith("https://"));
    assert.ok(sampleWithUrl, "Expected at least one officialListed=true item with verified officialUrl");
    const sampleWithUrlEl = doc.querySelector(`#maint-pk-body li.pk-item[data-pk-id="${sampleWithUrl.id}"]`);
    assert.ok(sampleWithUrlEl, `Should render ${sampleWithUrl.id}`);
    const officialLinkEl = sampleWithUrlEl.querySelector("[data-pk-official-link]");
    assert.ok(officialLinkEl, "Item with officialUrl must render 公式ページ link");
    assert.equal(officialLinkEl.getAttribute("href"), sampleWithUrl.officialUrl);
    assert.equal(officialLinkEl.getAttribute("target"), "_blank");
    assert.ok((officialLinkEl.getAttribute("rel") || "").includes("noopener"), "Official link must include rel=noopener");

    const sampleOfficialUnconfirmed = pkJson.items.find((it) => it.officialListed && !it.officialUrl);
    assert.ok(sampleOfficialUnconfirmed, "Expected at least one officialListed=true item without officialUrl");
    const sampleUnconfirmedEl = doc.querySelector(`#maint-pk-body li.pk-item[data-pk-id="${sampleOfficialUnconfirmed.id}"]`);
    assert.ok(sampleUnconfirmedEl, `Should render ${sampleOfficialUnconfirmed.id}`);
    const unconfirmedBadge = sampleUnconfirmedEl.querySelector("[data-pk-official-unconfirmed]");
    assert.ok(unconfirmedBadge, "officialListed=true without officialUrl must render 公式URL未確認");
    assert.equal(unconfirmedBadge.textContent.trim(), "公式URL未確認");

    // Bid reverse-lookup checks (client-side calculation against data/bids/index.json)
    const pkBidButtons = doc.querySelectorAll("#maint-pk-body button.pk-bid-link[data-pk-bid-count]");
    const pkBidEmpties = doc.querySelectorAll("#maint-pk-body .pk-bid-empty[data-pk-bid-count='0']");
    assert.ok(pkBidButtons.length > 0, "At least one product-keyword item must match collected bids");
    assert.ok(pkBidEmpties.length > 0, "Unmatched product-keyword items must display 収集範囲内の実績なし");
    assert.equal(pkBidEmpties[0].textContent.trim(), "収集範囲内の実績なし");
    const firstBidBtn = pkBidButtons[0];
    const firstBidHash = firstBidBtn.getAttribute("data-nav-hash") || "";
    assert.ok(firstBidHash.startsWith("#bids?q="), `Bid reverse-lookup link must target #bids?q=..., got ${firstBidHash}`);
    assert.ok(Number(firstBidBtn.getAttribute("data-pk-bid-count")) > 0);

    // Tapping bid reverse-lookup button navigates to #bids?q=... and returns cleanly to #maintenance
    firstBidBtn.click();
    assert.ok(app.win.location.hash.startsWith("#bids?q="), "Clicking pk bid button must navigate to #bids?q=...");
    assert.equal(doc.getElementById("view-bids").classList.contains("hidden"), false, "Bids view must become visible");
    // Reset bids filter so subsequent tests in this shared harness start with clean bidFilter
    const bidQReset = doc.getElementById("bid-q");
    if (bidQReset) bidQReset.value = "";
    const bidFormReset = doc.getElementById("bid-filter-form");
    if (bidFormReset) bidFormReset.dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
    assert.equal(app.win.location.hash, "#bids", "Resetting bid-q must clear ?q from #bids hash");
    doc.querySelector('[data-tab="maintenance"]').click();
    assert.equal(doc.getElementById("view-maintenance").classList.contains("hidden"), false);

    // Verify 44px tap target CSS for .pk-action-btn
    assert.ok(
      /\.pk-action-btn\s*\{[^}]*min-height:\s*44px/s.test(appCssText),
      ".pk-action-btn must enforce >=44px min-height"
    );

    // Priority filter chips
    const prioFocusBtn = doc.querySelector('#maint-pk-priority-filters [data-pk-priority-filter="重点"]');
    const prioExcludedBtn = doc.querySelector('#maint-pk-priority-filters [data-pk-priority-filter="対象外"]');
    const prioAllBtn = doc.querySelector('#maint-pk-priority-filters [data-pk-priority-filter="all"]');
    assert.ok(prioFocusBtn && prioExcludedBtn && prioAllBtn, "Priority filter chips must exist");

    prioFocusBtn.click();
    assert.equal(prioFocusBtn.getAttribute("aria-pressed"), "true");
    assert.ok(doc.getElementById("maint-pk-result-meta").textContent.includes(`絞り込み結果: ${pkFocusCount}件 / 全${pkTotal}件`));
    const focusDiscs = doc.querySelectorAll("#maint-pk-body details.pk-category-disclosure");
    for (const d of focusDiscs) {
      assert.equal(d.open, true, "Focus-filtered category disclosure must open");
      for (const li of d.querySelectorAll("li.pk-item")) {
        assert.equal(li.getAttribute("data-pk-item-priority"), "重点");
      }
    }

    prioExcludedBtn.click();
    assert.equal(prioExcludedBtn.getAttribute("aria-pressed"), "true");
    assert.ok(doc.getElementById("maint-pk-result-meta").textContent.includes(`絞り込み結果: ${pkExclCount}件 / 全${pkTotal}件`));
    const exclItems = doc.querySelectorAll("#maint-pk-body li.pk-item");
    assert.ok(exclItems.length >= pkExclCount);
    for (const li of exclItems) {
      assert.equal(li.getAttribute("data-pk-item-priority"), "対象外");
      assert.ok(li.classList.contains("pk-item-excluded"));
    }

    prioAllBtn.click();
    assert.equal(prioAllBtn.getAttribute("aria-pressed"), "true");
    const resetAllDiscs = doc.querySelectorAll("#maint-pk-body details.pk-category-disclosure");
    assert.equal(resetAllDiscs.length, pkCatCount);
    for (const d of resetAllDiscs) {
      assert.equal(d.open, false, "All category disclosures must close after returning to all priority");
    }

    // Verify CSS requirements: 16px+ input, 44px+ tap targets
    const pkCssSlice = appCssText.slice(appCssText.indexOf(".pk-search-wrap"));
    assert.ok(pkCssSlice.includes("font-size: 16px"), ".pk-search-input must enforce >=16px font-size");
    assert.ok(
      /\.pk-search-input\s*\{[^}]*min-height:\s*44px/s.test(pkCssSlice),
      ".pk-search-input must enforce >=44px min-height"
    );
    assert.ok(
      /\.pk-search-clear\s*\{[^}]*min-height:\s*44px/s.test(pkCssSlice),
      ".pk-search-clear must enforce >=44px min-height"
    );
    assert.ok(
      /\.pk-category-summary\s*\{[^}]*min-height:\s*44px/s.test(pkCssSlice),
      ".pk-category-summary must enforce >=44px min-height"
    );

    // Search tests: name, keyword, full-width/AND, 0 hits, clear
    const pkSearchInput = doc.getElementById("maint-pk-search");
    const pkSearchForm = doc.getElementById("maint-pk-search-form");
    const pkClearBtn = doc.getElementById("btn-maint-pk-clear");

    // 1. Name search (dynamic sample)
    const searchNameItem = pkJson.items.find((it) => /[A-Za-z]{4,}/.test(it.name)) || pkJson.items[0];
    const searchNameToken = (searchNameItem.name.match(/[A-Za-z]{4,}/) || [searchNameItem.name.slice(0, 4)])[0];
    pkSearchInput.value = searchNameToken;
    pkSearchForm.dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
    const geogrDiscs = doc.querySelectorAll("#maint-pk-body details.pk-category-disclosure");
    assert.ok(geogrDiscs.length >= 1, "Name search must match at least one category");
    for (const d of geogrDiscs) {
      assert.equal(d.open, true, "Matching category disclosure must open during search");
    }
    assert.ok(doc.getElementById("maint-pk-body").textContent.includes(searchNameItem.name));
    assert.equal(pkClearBtn.classList.contains("hidden"), false, "Clear button must show during search");

    // 2. Keyword search (dynamic sample)
    const searchKwItem = pkJson.items.find((it) => Array.isArray(it.keywords) && it.keywords.some((k) => k.length >= 3));
    const searchKw = searchKwItem.keywords.find((k) => k.length >= 3);
    pkSearchInput.value = searchKw;
    pkSearchForm.dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
    const plateauDiscs = doc.querySelectorAll("#maint-pk-body details.pk-category-disclosure");
    assert.ok(plateauDiscs.length >= 1);
    for (const d of plateauDiscs) {
      assert.equal(d.open, true, "Keyword matching category must open");
    }
    assert.ok(doc.getElementById("maint-pk-body").textContent.includes(searchKwItem.name));

    // 3. Full-width + multi-token AND search (dynamic ASCII-containing item, fallback to sample)
    const fwItem = pkJson.items.find((it) => /3D/i.test(it.name) && it.name.length >= 5);
    if (fwItem) {
      const restTok = fwItem.name.replace(/3D/i, "").trim().slice(0, 4);
      pkSearchInput.value = `３Ｄ ${restTok}`;
      pkSearchForm.dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
      const fwDiscs = doc.querySelectorAll("#maint-pk-body details.pk-category-disclosure");
      assert.ok(fwDiscs.length >= 1);
      for (const d of fwDiscs) assert.equal(d.open, true);
      assert.ok(doc.getElementById("maint-pk-body").textContent.includes(fwItem.name));
    }

    // 4. 0-hit search
    pkSearchInput.value = "一致しないテスト語句XYZ";
    pkSearchForm.dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
    assert.ok(doc.getElementById("maint-pk-empty"), "0-hit search must render #maint-pk-empty");

    // 5. Clear resets to all closed disclosures
    pkClearBtn.click();
    assert.equal(pkSearchInput.value, "");
    assert.equal(pkClearBtn.classList.contains("hidden"), true);
    const resetDiscs = doc.querySelectorAll("#maint-pk-body details.pk-category-disclosure");
    assert.equal(resetDiscs.length, pkCatCount);
    for (const d of resetDiscs) {
      assert.equal(d.open, false, "All category disclosures must close after clearing search");
    }

    // Error -> retry test (isolated harness)
    let failPk = true;
    const pkRetryHarness = createAppHarness({
      storageMap: new Map(),
      shouldFailFetch: (cleanPath) => failPk && cleanPath === "config/product-keywords.json"
    });
    try {
      await pkRetryHarness.flushMicrotasks();
      pkRetryHarness.doc.querySelector('[data-tab="maintenance"]').click();
      await pkRetryHarness.flushMicrotasks(12);
      assert.ok(pkRetryHarness.doc.getElementById("maint-pk-error"), "Fetch failure must show #maint-pk-error");
      const retryBtn = pkRetryHarness.doc.getElementById("btn-maint-pk-retry");
      assert.ok(retryBtn, "Fetch failure must show #btn-maint-pk-retry");
      assert.equal(pkRetryHarness.doc.getElementById("maint-pk-count").textContent.trim(), "読込失敗");

      failPk = false;
      retryBtn.click();
      await pkRetryHarness.flushMicrotasks(12);
      assert.equal(pkRetryHarness.doc.getElementById("maint-pk-error"), null, "Retry success must clear error box");
      assert.equal(pkRetryHarness.doc.getElementById("maint-pk-count").textContent.trim(), `${pkTotal}件`);
      const retriedDiscs = pkRetryHarness.doc.querySelectorAll("#maint-pk-body details.pk-category-disclosure");
      assert.equal(retriedDiscs.length, pkCatCount);
      for (const d of retriedDiscs) {
        assert.equal(d.open, false);
      }
    } finally {
      pkRetryHarness.cleanup();
    }

    // -----------------------------------------------------------------------
    // checkQuestions Stable ID migration tests (fixture-overridden for data-update resilience)
    // -----------------------------------------------------------------------
    const migCityA = councilIndexJson.cities[0].cityId;
    const migCityB = councilIndexJson.cities[1].cityId;
    const migPropA = proposalsJson.items.find((p) => p.cityId === migCityA) || proposalsJson.items[0];
    const migPropB = proposalsJson.items.find((p) => p.cityId === migCityB && p.id !== migPropA.id) || proposalsJson.items[1];
    const migPropC = proposalsJson.items.find((p) => p.id !== migPropA.id && p.id !== migPropB.id) || proposalsJson.items[2];
    const injectQuestions = (d, reverseA = false) => {
      const pA = d.items.find((x) => x.id === migPropA.id);
      const qListA = [1, 2, 3, 4].map((n) => ({
        id: `${migPropA.id}_q0${n}`,
        text: `${reverseA ? "改訂:" : ""}確認質問${n}`
      }));
      pA.checkQuestions = reverseA ? qListA.reverse() : qListA;
      const pB = d.items.find((x) => x.id === migPropB.id);
      pB.checkQuestions = [1, 2].map((n) => ({ id: `${migPropB.id}_q0${n}`, text: `B確認質問${n}` }));
      const pC = d.items.find((x) => x.id === migPropC.id);
      pC.checkQuestions = [{ id: `${migPropC.id}_q01`, text: "C確認質問1" }];
    };

    const legacyStorage = new Map([
      ["msl_v254_user_notes", JSON.stringify({
        [migPropA.id]: {
          decision: "attack",
          memo: "移行前メモ保持確認",
          nextDate: "2027-03-01",
          checked: [0, 1],
          updatedAt: "2026-12-20T10:00:00.000Z"
        },
        [migPropB.id]: {
          decision: "watch",
          memo: "混在・範囲外インデックス確認",
          nextDate: "",
          checked: [0, `${migPropB.id}_q02`, 99, 0],
          updatedAt: "2026-12-21T10:00:00.000Z"
        }
      })]
    ]);
    const migHarness = createAppHarness({
      storageMap: legacyStorage,
      overrideJson: { "data/proposals.json": (d) => injectQuestions(d, false) }
    });
    try {
      await migHarness.flushMicrotasks();
      const migratedNotes = JSON.parse(legacyStorage.get("msl_v254_user_notes"));
      assert.deepEqual(
        migratedNotes[migPropA.id].checked,
        [`${migPropA.id}_q01`, `${migPropA.id}_q02`],
        "Legacy index array [0, 1] must migrate to stable IDs"
      );
      assert.equal(migratedNotes[migPropA.id].memo, "移行前メモ保持確認");
      assert.equal(migratedNotes[migPropA.id].decision, "attack");
      assert.equal(migratedNotes[migPropA.id].nextDate, "2027-03-01");
      assert.equal(migratedNotes[migPropA.id].updatedAt, "2026-12-20T10:00:00.000Z");

      assert.deepEqual(
        migratedNotes[migPropB.id].checked,
        [`${migPropB.id}_q01`, `${migPropB.id}_q02`],
        "Mixed/out-of-range/duplicate indices must safely migrate and dedupe"
      );

      migHarness.doc.querySelector(`[data-open-city="${migPropA.cityId}"]`).click();
      await migHarness.flushMicrotasks();
      migHarness.doc.querySelector(`[data-open-proposal="${migPropA.id}"]`).click();
      await migHarness.flushMicrotasks();
      const cbs = migHarness.doc.querySelectorAll('#modal-check-questions input[type="checkbox"]');
      assert.equal(cbs.length, 4);
      assert.equal(cbs[0].checked, true);
      assert.equal(cbs[1].checked, true);
      assert.equal(cbs[2].checked, false);
      assert.equal(cbs[3].checked, false);
    } finally {
      migHarness.cleanup();
    }

    // Idempotency + Reorder & wording change invariance test
    const reorderedStorage = new Map(legacyStorage);
    const reorderHarness = createAppHarness({
      storageMap: reorderedStorage,
      overrideJson: { "data/proposals.json": (d) => injectQuestions(d, true) }
    });
    try {
      await reorderHarness.flushMicrotasks();
      const afterIdemp = JSON.parse(reorderedStorage.get("msl_v254_user_notes"));
      assert.deepEqual(
        afterIdemp[migPropA.id].checked,
        [`${migPropA.id}_q01`, `${migPropA.id}_q02`],
        "Migration must be idempotent on reload"
      );
      reorderHarness.doc.querySelector(`[data-open-city="${migPropA.cityId}"]`).click();
      await reorderHarness.flushMicrotasks();
      reorderHarness.doc.querySelector(`[data-open-proposal="${migPropA.id}"]`).click();
      await reorderHarness.flushMicrotasks();
      const rcbs = reorderHarness.doc.querySelectorAll('#modal-check-questions input[type="checkbox"]');
      assert.equal(rcbs.length, 4);
      assert.equal(rcbs[0].getAttribute("data-q-id"), `${migPropA.id}_q04`);
      assert.equal(rcbs[0].checked, false);
      assert.equal(rcbs[1].getAttribute("data-q-id"), `${migPropA.id}_q03`);
      assert.equal(rcbs[1].checked, false);
      assert.equal(rcbs[2].getAttribute("data-q-id"), `${migPropA.id}_q02`);
      assert.equal(rcbs[2].checked, true);
      assert.equal(rcbs[3].getAttribute("data-q-id"), `${migPropA.id}_q01`);
      assert.equal(rcbs[3].checked, true);

      // JSON import converts legacy index checked: [0] and keeps stable ID checked
      reorderHarness.win.history.back();
      await reorderHarness.flushMicrotasks();
      reorderHarness.doc.querySelector('[data-tab="maintenance"]').click();
      await reorderHarness.flushMicrotasks();
      const impInput = reorderHarness.doc.getElementById("input-notes-import");
      const importPayload = {
        [migPropB.id]: {
          decision: "watch",
          memo: "旧形式バックアップ",
          nextDate: "",
          checked: [0],
          updatedAt: "2026-12-29T00:00:00.000Z"
        },
        [migPropC.id]: {
          decision: "nurture",
          memo: "新形式バックアップ",
          nextDate: "",
          checked: [`${migPropC.id}_q01`],
          updatedAt: "2026-12-29T00:00:00.000Z"
        }
      };
      impInput.dispatchEvent({
        type: "change",
        bubbles: true,
        target: { files: [{ name: "mig.json", _content: JSON.stringify(importPayload) }], value: "mig.json" }
      });
      reorderHarness.doc.getElementById("btn-notes-import-exec").click();
      const afterImp = JSON.parse(reorderedStorage.get("msl_v254_user_notes"));
      assert.deepEqual(afterImp[migPropB.id].checked, [`${migPropB.id}_q01`]);
      assert.deepEqual(afterImp[migPropC.id].checked, [`${migPropC.id}_q01`]);
    } finally {
      reorderHarness.cleanup();
    }
    console.log("PASS [checkQuestions Stable ID]: legacy index->ID migration, dedupe/OOB, idempotency, reorder+text-change invariance, JSON import conversion");

    // -----------------------------------------------------------------------
    // checkQuestions guide metadata: zero extra fetch, initially closed, ID->name resolution
    // -----------------------------------------------------------------------
    const cqPropsJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/proposals.json"), "utf8"));
    const cqPkJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config/product-keywords.json"), "utf8"));
    const cqPkNameById = new Map(cqPkJson.items.map((it) => [it.id, it.name]));
    const cqTargetProp = cqPropsJson.items[0];
    const cqFirstQ = cqTargetProp.checkQuestions[0];
    const cqHarness = createAppHarness({ storageMap: new Map() });
    try {
      await cqHarness.flushMicrotasks();
      const normQs = cqHarness.win.PublicEyeShared.normalizeCheckQuestions(cqTargetProp);
      assert.equal(normQs[0].targetIssue, cqFirstQ.targetIssue, "normalizeCheckQuestions must preserve targetIssue");
      assert.deepEqual(Array.from(normQs[0].productIds), cqFirstQ.productIds, "normalizeCheckQuestions must preserve productIds");
      assert.equal(normQs[0].followUp, cqFirstQ.followUp, "normalizeCheckQuestions must preserve followUp");

      const pkFetchesBefore = cqHarness.fetchCalls.filter((u) => String(u).includes("config/product-keywords.json")).length;
      cqHarness.doc.querySelector(`[data-open-city="${cqTargetProp.cityId}"]`).click();
      await cqHarness.flushMicrotasks();
      cqHarness.doc.querySelector(`[data-open-proposal="${cqTargetProp.id}"]`).click();
      await cqHarness.flushMicrotasks();
      const pkFetchesAfterModal = cqHarness.fetchCalls.filter((u) => String(u).includes("config/product-keywords.json")).length;
      assert.equal(pkFetchesAfterModal, pkFetchesBefore, "Opening proposal modal must NOT trigger product-keywords.json fetch");

      const guideDisclosures = cqHarness.doc.querySelectorAll("#modal-check-questions details.check-question-guide");
      assert.equal(guideDisclosures.length, cqTargetProp.checkQuestions.length, "Each rewritten question must render a collapsible guide disclosure");
      for (const d of guideDisclosures) {
        assert.equal(d.open, false, "Check question guide disclosures must be initially closed");
      }
      const firstBlock = cqHarness.doc.querySelector("#modal-check-questions .check-question-block");
      assert.ok(firstBlock && firstBlock.textContent.includes(cqFirstQ.targetIssue), "Guide must contain targetIssue");
      assert.ok(firstBlock.textContent.includes(cqFirstQ.followUp), "Guide must contain followUp");
      const firstProdTag = firstBlock.querySelector("[data-product-id]");
      assert.ok(firstProdTag, "Guide must render product tag with data-product-id");
      assert.equal(firstProdTag.textContent, cqFirstQ.productIds[0], "When productKeywords not loaded, tag must fall back to product ID");

      // Load product-keywords via Maintenance tab, then reopen proposal modal -> resolves to product name
      cqHarness.win.history.back();
      await cqHarness.flushMicrotasks();
      cqHarness.doc.querySelector('[data-tab="maintenance"]').click();
      await cqHarness.flushMicrotasks(12);
      cqHarness.doc.querySelector(`[data-open-city="${cqTargetProp.cityId}"]`).click();
      await cqHarness.flushMicrotasks();
      cqHarness.doc.querySelector(`[data-open-proposal="${cqTargetProp.id}"]`).click();
      await cqHarness.flushMicrotasks();
      const resolvedTag = cqHarness.doc.querySelector("#modal-check-questions .check-question-block [data-product-id]");
      assert.equal(
        resolvedTag.textContent,
        cqPkNameById.get(cqFirstQ.productIds[0]),
        "When productKeywords is already loaded, tag must resolve productId to product name"
      );
      console.log("PASS [checkQuestions Guide UI]: metadata preserved, initially closed disclosure, zero extra fetch, ID fallback -> name resolution");
    } finally {
      cqHarness.cleanup();
    }

    // Invariant: no new localStorage keys added
    const allowedKeys = new Set(["msl_v254_user_notes", "msl_v254_reports", "msl_v254_settings"]);
    for (const k of sharedStorage.keys()) {
      assert.ok(allowedKeys.has(k), `Unexpected localStorage key: ${k}`);
    }
    console.log(`PASS [Product Keywords Ledger]: ${pkTotal} items / ${pkCatCount} categories (${pkEntrySum} entries, initially closed), priority focus/filter/sort, search/AND/FW/clear, error->retry, SW & offline save`);

    // -----------------------------------------------------------------------
    // M-03 UI freshness granularity + patrol summary + review queue badges
    // -----------------------------------------------------------------------
    const freshnessPropsJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "data/proposals.json"), "utf8"));
    const stalePropId = freshnessPropsJson.items[0].id;
    const freshPropId = freshnessPropsJson.items[1].id;
    const freshnessHarness = createAppHarness({
      storageMap: new Map(),
      overrideJson: {
        "data/proposals.json": (d) => {
          d.updatedAt = "2026-12-20";
          d.items[0].lastVerifiedAt = "2026-12-20";
          d.items[1].lastVerifiedAt = "2026-12-29";
          // Ensure staleProp has a budget/plan ref so it triggers stale
          if (!d.items[0].evidenceRefs.budgets.length) {
            d.items[0].evidenceRefs.budgets = [d.items[0].cityId];
          }
        },
        "state/proposal-review-summary.json": (q) => {
          q.items = [{
            queueId: `cand:${stalePropId}:bids:999:bid_new:deadbeef`,
            status: "open",
            priority: "high",
            proposalId: stalePropId,
            cityId: freshnessPropsJson.items[0].cityId,
            sourceLayer: "bids",
            sourceId: "999",
            orderedRisk: true
          }];
          q.summary = { total: 1, open: 1, in_review: 0, resolved: 0, dismissed: 0, orderedRiskOpen: 1 };
        }
      }
    });
    try {
      await freshnessHarness.flushMicrotasks();
      freshnessHarness.doc.querySelector('[data-tab="proposals"]').click();
      await freshnessHarness.flushMicrotasks();
      const staleCard = freshnessHarness.doc.querySelector(`[data-proposal-card="${stalePropId}"]`);
      const freshCard = freshnessHarness.doc.querySelector(`[data-proposal-card="${freshPropId}"]`);
      assert.ok(staleCard && staleCard.textContent.includes("既発注化要注意"), "Stale proposal with orderedRisk queue item must show badge");
      assert.ok(staleCard.textContent.includes("要再確認"), "Stale proposal must show per-proposal stale badge");
      assert.ok(freshCard && !freshCard.textContent.includes("要再確認"), "Fresh proposal must not fire false alarm just because proposals.updatedAt lags");

      freshnessHarness.doc.querySelector('[data-tab="maintenance"]').click();
      await freshnessHarness.flushMicrotasks();
      const patrolEl = freshnessHarness.doc.getElementById("maint-patrol-summary");
      assert.ok(patrolEl && patrolEl.textContent.includes("収集台帳"), "Maintenance must render 5-layer collection ledger summary");
      assert.ok(patrolEl.textContent.includes("仮説見直しキュー"), "Maintenance must render review queue summary");
      assert.ok(patrolEl.textContent.includes("既発注化要注意: 1件"), "Maintenance must display orderedRiskOpen count");
    } finally {
      freshnessHarness.cleanup();
    }
    console.log("PASS [M-03 UI freshness]: per-proposal 4-source freshness, orderedRisk badge, 5-layer ledger & queue summary");

    // -----------------------------------------------------------------------
    // A-02 Lazy bid detail load + A-04 Budget archives rendering (isolated harness)
    // -----------------------------------------------------------------------
    const stage1Harness = createAppHarness({
      storageMap: new Map(),
      overrideJson: {
        "data/budgets.json": (d) => {
          const hk = d.items.find((x) => x.cityId === "hidaka");
          if (hk) {
            hk.archives = [{
              fiscalYear: "2025",
              status: "VERIFIED",
              budgetType: "当初予算",
              title: "令和7年度アーカイブ予算テスト",
              amount: "10,000千円",
              officialUrl: "https://www.city.hidaka.lg.jp/information/79/84/r8_zaisei/34519.html",
              sources: [],
              items: [{
                id: "bud_hidaka_2025_archive_test",
                name: "アーカイブ事業明細テスト",
                amount: "5,000千円",
                sourceUrl: "https://www.city.hidaka.lg.jp/material/files/group/6/R8_ippan.pdf",
                pdfPage: 1,
                proposalIds: ["hidaka_komasho_gis"]
              }]
            }];
          }
        }
      }
    });
    try {
      await stage1Harness.flushMicrotasks();
      assert.ok(
        !stage1Harness.fetchCalls.some((u) => /data\/bids\/(?!index\.json)[a-z]+\.json/.test(String(u))),
        "Initial boot must not fetch per-city bid detail files"
      );
      stage1Harness.doc.querySelector('[data-tab="bids"]').click();
      await stage1Harness.flushMicrotasks();
      const firstBidOpen = stage1Harness.doc.querySelector('#bids-list [data-open-bid]');
      assert.ok(firstBidOpen, "Expected bid detail button in bids list");
      firstBidOpen.click();
      await stage1Harness.flushMicrotasks(12);
      assert.ok(
        stage1Harness.fetchCalls.some((u) => /data\/bids\/(?!index\.json)[a-z]+\.json/.test(String(u))),
        "Opening bid detail modal must lazy-load per-city bid detail JSON"
      );
      stage1Harness.win.history.back();
      await stage1Harness.flushMicrotasks();

      // Verify A-04 budget archives disclosure on city detail and proposal modal
      stage1Harness.doc.querySelector('[data-tab="home"]').click();
      await stage1Harness.flushMicrotasks();
      stage1Harness.doc.querySelector('[data-open-city="hidaka"]').click();
      await stage1Harness.flushMicrotasks();
      const archDisc = stage1Harness.doc.querySelector('[data-budget-archives="1"]');
      assert.ok(archDisc, "City detail must render collapsible budget archives disclosure when archives[] is non-empty");
      assert.ok(archDisc.textContent.includes("令和7年度アーカイブ予算テスト"));

      stage1Harness.doc.querySelector('[data-open-proposal="hidaka_komasho_gis"]').click();
      await stage1Harness.flushMicrotasks();
      const propBudEv = stage1Harness.doc.querySelector('#modal-evidence-section [data-evidence-category="budgets"]');
      assert.ok(propBudEv && propBudEv.textContent.includes("アーカイブ事業明細テスト"), "Proposal modal must render linked archived budget items");
      assert.ok(propBudEv.textContent.includes("FY2025アーカイブ"), "Archived budget item must show FY archive tag");
    } finally {
      stage1Harness.cleanup();
    }
    console.log("PASS [Stage1 A-02/A-04 UI]: lazy bid detail fetch & budget archives rendering");

    // -----------------------------------------------------------------------
    // Stage 2: A-05 UNVERIFIED badge/filter, A-06 sources[] modal + MD, A-12 onboarding & MD options
    // -----------------------------------------------------------------------
    doc.querySelector('[data-tab="bids"]').click();
    await app.flushMicrotasks();
    const bidVerSel = doc.getElementById("bid-verification");
    assert.ok(bidVerSel, "Bids tab must include #bid-verification filter");

    // Unverified filter
    bidVerSel.value = "unverified";
    bidVerSel.dispatchEvent({ type: "change", bubbles: true });
    await app.flushMicrotasks();
    const unvCards = doc.querySelectorAll("#bids-list .item-card");
    assert.ok(unvCards.length > 0, "Unverified filter should return UNVERIFIED bids");
    assert.ok(unvCards.every((el) => el.getAttribute("data-bid-verif") === "UNVERIFIED"), "All filtered cards must be UNVERIFIED");
    assert.ok(unvCards[0].textContent.includes("原票未照合"), "UNVERIFIED bid card must show 原票未照合 badge");
    unvCards[0].querySelector("[data-open-bid]").click();
    await app.flushMicrotasks(12);
    assert.ok(doc.getElementById("modal-body").textContent.includes("原票未照合レコード"), "UNVERIFIED bid modal must display warning callout");
    app.win.history.back();
    await app.flushMicrotasks();

    // Verified filter
    bidVerSel.value = "verified";
    bidVerSel.dispatchEvent({ type: "change", bubbles: true });
    await app.flushMicrotasks();
    const verCards = doc.querySelectorAll("#bids-list .item-card");
    assert.ok(verCards.length > 0, "Verified filter should return verified bids");
    assert.ok(
      verCards.every((el) => ["VERIFIED", "VERIFIED_CORRECTED"].includes(el.getAttribute("data-bid-verif"))),
      "Verified filter must exclude UNVERIFIED bids"
    );

    // A-06: promoted direct PDF bid shows direct link + sources[] list in detail modal
    const bidQEl = doc.getElementById("bid-q");
    bidVerSel.value = "";
    bidQEl.value = "380943";
    doc.getElementById("bid-filter-form").dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
    await app.flushMicrotasks();
    const promotedBtn = doc.querySelector('#bids-list [data-open-bid]');
    assert.ok(promotedBtn, "Promoted bid 380943 must be found");
    promotedBtn.click();
    await app.flushMicrotasks(12);
    const modalBodyText = doc.getElementById("modal-body").textContent;
    assert.ok(modalBodyText.includes("公式出典一覧（sources・2件）"), `Modal must show bid.sources[] list (got: ${modalBodyText.slice(0, 300)})`);
    assert.ok(modalBodyText.includes("1783905821_doc_291_0.pdf"), "Modal must show promoted direct PDF URL");
    assert.ok(modalBodyText.includes("埼玉県電子入札総合案内"), "Modal must keep county portal entry in sources[]");
    app.win.history.back();
    await app.flushMicrotasks();
    doc.getElementById("btn-bid-reset").click();
    await app.flushMicrotasks();

    // A-05/A-06/A-12 MD checks
    assert.ok(allDl.content.includes("原票照合済") && allDl.content.includes("原票未照合"), "Exported MD must distinguish verified/unverified bids");
    assert.ok(allDl.content.includes("関連出典:"), "Exported MD must include bid.sources[] extra links");
    for (const c of app.win.APP_META.cities) {
      assert.ok(typeof c.region === "string" && c.region.length > 0, `City ${c.cityId} must define region`);
      assert.ok(["core", "standard", "watch"].includes(c.tier), `City ${c.cityId} must define valid tier`);
      assert.ok(["active", "onboarding"].includes(c.status), `City ${c.cityId} must define valid status`);
    }
    const regionCliMd = execFileSync(process.execPath, ["scripts/export_brief_md.mjs", "--region", "川越比企", "--generated-at", "FIXED"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024
    });
    assert.ok(regionCliMd.includes("鶴ヶ島市") && regionCliMd.includes("川島町") && !regionCliMd.includes("## 1. 春日部市"), "MD --region must filter municipalities");
    const digestCliMd = execFileSync(process.execPath, ["scripts/export_brief_md.mjs", "--digest", "--generated-at", "FIXED"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024
    });
    assert.ok(digestCliMd.includes("急ぎ仮説ダイジェスト") && !digestCliMd.includes("### 直近の議会動向サマリ【事実】"), "MD --digest must emit urgent-only digest");
    // A-12 concurrency limit check on saveAllCitiesOffline (direct fetch tracking)
    const appDataSrc = fs.readFileSync(path.join(REPO_ROOT, "assets/app-data.js"), "utf8");
    assert.ok(appDataSrc.includes("OFFLINE_SAVE_CONCURRENCY = 4"), "app-data.js must define OFFLINE_SAVE_CONCURRENCY = 4");
    assert.ok(appDataSrc.includes("runWithConcurrency(taskFns, OFFLINE_SAVE_CONCURRENCY)"), "saveAllCitiesOffline must use runWithConcurrency");
    console.log("PASS [Stage2 A-05/A-06/A-11/A-12 UI]: UNVERIFIED badge/filter/notice, bid.sources[] modal/MD, onboarding metadata, MD --region/--digest, concurrency limit");

    // -----------------------------------------------------------------------
    // Stage 3: A-13 exceptions/deletedRecords, A-14 recordKey disambiguation,
    //          A-16 generation mismatch banner, manifest size label, search cache
    // -----------------------------------------------------------------------
    // A-13: bids exceptions show channel/period/checkedAt & deletedRecords live in separate disclosure
    doc.querySelector('[data-tab="bids"]').click();
    await app.flushMicrotasks();
    const exBoxHtml = doc.getElementById("bids-exceptions-box").innerHTML;
    assert.ok(exBoxHtml.includes("県電子入札"), "A-13: exceptions box must display channel label");
    assert.ok(exBoxHtml.includes("2026-12-02〜2026-12-28"), "A-13: exceptions box must display period");
    assert.ok(exBoxHtml.includes("確認日: 2026-12-28"), "A-13: exceptions box must display checkedAt");
    assert.ok(exBoxHtml.includes("削除履歴を見る（1件）"), "A-13: deletedRecords must appear in separate disclosure");
    assert.ok(exBoxHtml.includes("削除済"), "A-13: deleted record must show Japanese status 削除済");
    assert.ok(allDl.content.includes("削除履歴（1件）"), "A-13: exported MD must include separated deletedRecords section");
    assert.ok(allDl.content.includes("系統: 県電子入札"), "A-13: exported MD must include exception channel metadata");

    // A-14: cross-city identical controlNo resolves strictly by recordKey (no backlink bleed)
    const stage3SharedHarness = createAppHarness({
      storageMap: new Map(),
      overrideJson: {
        "data/bids/index.json": (d) => {
          d.items.push(
            {
              recordKey: "設計・調査・測量|上尾市|777999",
              controlNo: "777999",
              cityId: "ageo",
              category: "設計・調査・測量",
              openDate: "2026-12-29",
              title: "上尾共有番号テストA",
              office: "道路課",
              winner: "テストA社",
              winnerCorpNo: null,
              amount: 100000,
              amountBasis: "total",
              priceBasis: "税抜",
              contractStatus: "UNKNOWN",
              directLinkStatus: "portal_only",
              verificationStatus: "VERIFIED",
              officialUrl: "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
              participantsCount: 1
            },
            {
              recordKey: "設計・調査・測量|春日部市|777999",
              controlNo: "777999",
              cityId: "kasukabe",
              category: "設計・調査・測量",
              openDate: "2026-12-29",
              title: "春日部共有番号テストB",
              office: "道路課",
              winner: "テストB社",
              winnerCorpNo: null,
              amount: 200000,
              amountBasis: "total",
              priceBasis: "税抜",
              contractStatus: "UNKNOWN",
              directLinkStatus: "portal_only",
              verificationStatus: "VERIFIED",
              officialUrl: "https://www.pref.saitama.lg.jp/a0212/densinyusatsu/index.html",
              participantsCount: 1
            }
          );
        },
        "data/proposals.json": (d) => {
          const ageoProp = d.items.find((p) => p.cityId === "ageo");
          ageoProp.evidenceRefs.bids.push("設計・調査・測量|上尾市|777999");
        }
      }
    });
    try {
      await stage3SharedHarness.flushMicrotasks();
      stage3SharedHarness.doc.querySelector('[data-tab="bids"]').click();
      await stage3SharedHarness.flushMicrotasks();
      const qEl = stage3SharedHarness.doc.getElementById("bid-q");
      qEl.value = "777999";
      stage3SharedHarness.doc.getElementById("bid-filter-form").dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
      await stage3SharedHarness.flushMicrotasks();
      const sharedCards = stage3SharedHarness.doc.querySelectorAll("#bids-list .item-card");
      assert.equal(sharedCards.length, 2, "A-14: both bids sharing controlNo across cities must render");
      const ageoCard = sharedCards.find((el) => el.textContent.includes("上尾共有番号テストA"));
      const kasuCard = sharedCards.find((el) => el.textContent.includes("春日部共有番号テストB"));
      assert.ok(ageoCard && ageoCard.textContent.includes("関連仮説 1件"), "A-14: Ageo bid must show 1 linked proposal");
      assert.ok(kasuCard && !kasuCard.textContent.includes("関連仮説"), "A-14: Kasukabe bid with same controlNo must NOT receive Ageo backlink");
    } finally {
      stage3SharedHarness.cleanup();
    }

    // A-16: generation mismatch banner + reload button + dynamic offline size from manifest
    let mismatchActive = true;
    const genHarness = createAppHarness({
      storageMap: new Map(),
      overrideJson: {
        "data/manifest.json": (d) => {
          d.offlineCache = {
            initialDataBytes: 1048576,
            offlineSaveBytes: 3355443,
            totalDataBytes: 4404019
          };
          if (mismatchActive) {
            d.layers.bids.count = 999;
            d.layers.bids.updatedAt = "2099-01-01";
          }
        }
      }
    });
    try {
      await genHarness.flushMicrotasks();
      const genBanner = genHarness.doc.getElementById("generation-mismatch-banner");
      assert.ok(genBanner && !genBanner.classList.contains("hidden"), "A-16: generation mismatch banner must be visible on mismatch");
      assert.ok(genBanner.textContent.includes("データ世代ズレを検知"), "A-16: banner must warn about generation drift");
      assert.ok(genBanner.textContent.includes("999"), "A-16: banner must display expected manifest count");

      // Reload button fetches matching manifest and clears banner
      mismatchActive = false;
      genHarness.doc.getElementById("btn-reload-generation").click();
      await genHarness.flushMicrotasks(20);
      assert.equal(genBanner.classList.contains("hidden"), true, "A-16: banner must hide after reload resolves mismatch");

      // Offline save button reflects manifest.offlineCache.offlineSaveBytes (3355443 / 1048576 = 3.2MB)
      genHarness.doc.querySelector('[data-tab="maintenance"]').click();
      await genHarness.flushMicrotasks();
      assert.ok(
        genHarness.doc.getElementById("btn-maint-offline-save").textContent.includes("約3.2MB"),
        "A-16: offline save button must track manifest.offlineCache.offlineSaveBytes"
      );
    } finally {
      genHarness.cleanup();
    }

    // A-16: pre-normalized search cache avoids calling String.prototype.normalize per record during filtering
    const origNormalize = String.prototype.normalize;
    let normCalls = 0;
    String.prototype.normalize = function (...args) {
      normCalls += 1;
      return origNormalize.apply(this, args);
    };
    try {
      doc.querySelector('[data-tab="bids"]').click();
      await app.flushMicrotasks();
      normCalls = 0;
      const bq = doc.getElementById("bid-q");
      bq.value = "道路台帳 パスコ";
      doc.getElementById("bid-filter-form").dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
      await app.flushMicrotasks();
      assert.ok(normCalls < 20, `A-16: bid search must use pre-normalized cache (normalize calls=${normCalls})`);
      assert.ok(doc.getElementById("bids-list").textContent.includes("道路台帳"), "A-16: cached bid search must return matching records");
      doc.getElementById("btn-bid-reset").click();
      await app.flushMicrotasks();

      doc.querySelector('[data-tab="council"]').click();
      await app.flushMicrotasks();
      normCalls = 0;
      const cq = doc.getElementById("council-q");
      cq.value = "道路 台帳";
      doc.getElementById("council-filter-form").dispatchEvent({ type: "submit", bubbles: true, preventDefault() {} });
      await app.flushMicrotasks();
      assert.ok(normCalls < 20, `A-16: council search must use pre-normalized cache (normalize calls=${normCalls})`);
      doc.getElementById("btn-council-reset").click();
      await app.flushMicrotasks();
    } finally {
      String.prototype.normalize = origNormalize;
    }
    console.log("PASS [Stage3 A-13/A-14/A-16 UI]: exceptions/deletedRecords, recordKey disambiguation, generation banner, dynamic offline size, pre-normalized search cache");

    // -----------------------------------------------------------------------
    // Update Activity Page (#activity): routing, lazy ledger load, filter, sort,
    // alert thresholds, year-end holiday shift, unknown handling, back nav
    // -----------------------------------------------------------------------
    // 1. Fresh harness: verify collection-ledger.json is NOT fetched on initial #home load
    const actHarness = createAppHarness({ storageMap: new Map() });
    try {
      await actHarness.flushMicrotasks();
      assert.equal(
        actHarness.fetchCalls.some((u) => u.includes("collection-ledger.json")),
        false,
        "Activity: state/collection-ledger.json must NOT be fetched during initial #home load"
      );

      // Verify no new top/mobile nav tabs were added (strictly 5 tabs each)
      assert.equal(actHarness.doc.querySelectorAll("#desktop-nav [data-tab]").length, 5, "Desktop nav must remain 5 tabs");
      assert.equal(actHarness.doc.querySelectorAll("#mobile-nav [data-tab]").length, 5, "Mobile nav must remain 5 tabs");

      // Navigate to #maintenance -> verify transition link/button exists
      actHarness.doc.querySelector('[data-tab="maintenance"]').click();
      await actHarness.flushMicrotasks(12);
      const toActLink = actHarness.doc.getElementById("btn-maint-to-activity");
      assert.ok(toActLink, "Maintenance view must include #btn-maint-to-activity link");
      assert.equal(toActLink.getAttribute("href"), "#activity", "Transition link must point to #activity");

      // Fix deterministic date 2026-12-30 for current repo snapshot assertions
      actHarness.win.__ACTIVITY_TODAY_OVERRIDE__ = "2026-12-30";

      // Click transition link -> navigates to #activity
      toActLink.click();
      await actHarness.flushMicrotasks(12);
      assert.equal(actHarness.win.location.hash, "#activity", "Clicking transition link must navigate to #activity");
      assert.equal(actHarness.doc.getElementById("view-activity").classList.contains("hidden"), false, "#view-activity must be visible");
      assert.equal(actHarness.doc.getElementById("view-maintenance").classList.contains("hidden"), true, "#view-maintenance must be hidden");
      assert.equal(
        actHarness.doc.querySelector('#mobile-nav [data-tab="maintenance"]').getAttribute("aria-selected"),
        "true",
        "Maintenance tab should remain active while viewing #activity"
      );

      // Verify 9 cities x 5 layers = 45 rows rendered
      const allRows = actHarness.doc.querySelectorAll("#activity-list [data-activity-row]");
      assert.equal(allRows.length, 45, `Activity page must render 9x5=45 rows (got ${allRows.length})`);

      // Verify summary values on 2026-12-30:
      // overdue = 0, approaching = 1 (ageo council nextCheckAt=2027-01-05 -> 6d left <= 7d), focus = oldest approaching (2026-12-27, 3d)
      const ovText = actHarness.doc.querySelector('[data-activity-summary="overdue"]').textContent;
      const apText = actHarness.doc.querySelector('[data-activity-summary="approaching"]').textContent;
      const oldText = actHarness.doc.querySelector('[data-activity-summary="oldest"]').textContent;
      assert.ok(ovText.includes("0件"), `Expected 0 overdue on 2026-12-30, got: ${ovText}`);
      assert.ok(apText.includes("1件"), `Expected 1 approaching (Ageo council 6d left) on 2026-12-30, got: ${apText}`);
      assert.ok(oldText.includes("最も古い接近項目"), `Expected approaching focus label on 2026-12-30, got: ${oldText}`);
      assert.ok(oldText.includes("2026-12-27") && oldText.includes("3日経過"), `Expected oldest 2026-12-27 (3日経過), got: ${oldText}`);

      // Verify default sort is priority ("要対応順": overdue -> approaching -> unknown -> ok, then ageDays desc)
      assert.equal(
        actHarness.doc.querySelector('[data-activity-sort="priority"]').getAttribute("aria-pressed"),
        "true",
        "Default sort button must be 'priority' (要対応順)"
      );
      assert.equal(allRows[0].getAttribute("data-alert"), "approaching", "First row in default priority sort on 2026-12-30 must be approaching");
      assert.equal(allRows[0].getAttribute("data-city-id"), "ageo", "First row on 2026-12-30 must be ageo council");
      assert.equal(allRows[0].getAttribute("data-layer"), "council");

      // Verify bids rows include real-data unverified counts ("未照合 N/M件") and sum to 705/844
      const bidRows = allRows.filter((el) => el.getAttribute("data-layer") === "bids");
      assert.equal(bidRows.length, 9, "All 9 cities must have a bids activity row");
      let sumUnverified = 0;
      let sumTotal = 0;
      bidRows.forEach((el) => {
        const cid = el.getAttribute("data-city-id");
        const m = /未照合 (\d+)\/(\d+)件/.exec(el.textContent);
        assert.ok(m, `Bids row for ${cid} must include '未照合 N/M件' note, got: ${el.textContent}`);
        sumUnverified += Number(m[1]);
        sumTotal += Number(m[2]);
        if (cid === "tsurugashima") {
          assert.ok(
            el.textContent.includes("未照合 0/27件（全件照合済）"),
            `Tsurugashima bids row must clearly indicate 0 unverified, got: ${el.textContent}`
          );
        }
      });
      assert.equal(sumUnverified, 705, `Total unverified bids across 9 cities must be 705 (got ${sumUnverified})`);
      assert.equal(sumTotal, 844, `Total bids across 9 cities must be 844 (got ${sumTotal})`);

      // Verify Ageo council row has approaching badge with text label (not color-only)
      const ageoCouncilRow = allRows.find(
        (el) => el.getAttribute("data-city-id") === "ageo" && el.getAttribute("data-layer") === "council"
      );
      assert.ok(ageoCouncilRow, "Ageo council row must exist");
      assert.equal(ageoCouncilRow.getAttribute("data-alert"), "approaching");
      assert.ok(ageoCouncilRow.textContent.includes("期限接近"), "Approaching row must include text label '期限接近'");
      assert.ok(ageoCouncilRow.textContent.includes("2027-01-05"), "Ageo council row must display nextCheckAt 2027-01-05");

      // Switch sort to oldest order
      actHarness.doc.querySelector('[data-activity-sort="oldest"]').click();
      await actHarness.flushMicrotasks();
      assert.equal(actHarness.win.location.hash, "#activity?sort=oldest", "Oldest sort must sync hash");
      const oldestSortedRows = actHarness.doc.querySelectorAll("#activity-list [data-activity-row]");
      const firstAge = Number(oldestSortedRows[0].getAttribute("data-age-days"));
      const lastAge = Number(oldestSortedRows[oldestSortedRows.length - 1].getAttribute("data-age-days"));
      assert.ok(firstAge >= lastAge && firstAge === 3 && lastAge === 0, `Oldest sort must be ageDays desc (first=${firstAge}, last=${lastAge})`);

      // Switch back to priority order -> omits default sort from hash
      actHarness.doc.querySelector('[data-activity-sort="priority"]').click();
      await actHarness.flushMicrotasks();
      assert.equal(actHarness.win.location.hash, "#activity", "Default priority sort must omit ?sort from hash");

      // Switch sort to city order
      actHarness.doc.querySelector('[data-activity-sort="city"]').click();
      await actHarness.flushMicrotasks();
      assert.equal(actHarness.win.location.hash, "#activity?sort=city", "City sort must sync hash");
      const citySortedRows = actHarness.doc.querySelectorAll("#activity-list [data-activity-row]");
      assert.equal(citySortedRows[0].getAttribute("data-city-id"), "kasukabe", "City sort must start with kasukabe");
      assert.equal(citySortedRows[0].getAttribute("data-layer"), "council", "City sort must start with council layer");
      assert.equal(citySortedRows[4].getAttribute("data-city-id"), "kasukabe", "First 5 rows must belong to kasukabe");
      assert.equal(citySortedRows[5].getAttribute("data-city-id"), "ageo", "6th row must start ageo");

      // Filter by single municipality (ageo)
      const actCitySel = actHarness.doc.getElementById("activity-city");
      actCitySel.value = "ageo";
      actCitySel.dispatchEvent({ type: "change", bubbles: true });
      await actHarness.flushMicrotasks();
      assert.equal(actHarness.win.location.hash, "#activity?city=ageo&sort=city", "City filter must sync hash");
      const ageoRows = actHarness.doc.querySelectorAll("#activity-list [data-activity-row]");
      assert.equal(ageoRows.length, 5, "Single-city filter must show 5 layer rows");
      assert.ok(ageoRows.every((el) => el.getAttribute("data-city-id") === "ageo"), "All filtered rows must be ageo");

      // Back button returns to #maintenance
      actHarness.doc.getElementById("btn-activity-back").click();
      await actHarness.flushMicrotasks();
      assert.equal(actHarness.win.location.hash, "#maintenance", "Back button must return to #maintenance");
      assert.equal(actHarness.doc.getElementById("view-maintenance").classList.contains("hidden"), false, "#view-maintenance must be visible after back");
    } finally {
      actHarness.cleanup();
    }

    // 2. Direct cold boot to #activity -> lazy-loads ledger, tests holiday shift, overdue, 20% rule, and missing data
    const actDirectHarness = createAppHarness({
      storageMap: new Map(),
      initialHash: "#activity"
    });
    try {
      await actDirectHarness.flushMicrotasks(15);
      assert.equal(
        actDirectHarness.fetchCalls.some((u) => u.includes("collection-ledger.json")),
        true,
        "Direct #activity load must lazy-fetch state/collection-ledger.json"
      );
      const helper = actDirectHarness.win.PublicEyeActivity;
      assert.ok(helper, "PublicEyeActivity helper must be available");

      // Holiday shift parity with scripts/check_freshness.py:
      // 2026-12-30 + 14d = 2027-01-13 overlaps 12/29..01/03 -> +5d shift -> effective due 2027-01-18
      assert.equal(helper.holidayShiftDaysForInterval("2026-12-30", "2027-01-13"), 5, "Year-end overlap must shift by 5 days");
      assert.equal(helper.holidayShiftDaysForInterval("2026-06-01", "2026-06-15"), 0, "Non-holiday interval must shift by 0 days");
      assert.equal(helper.shiftDateIfInHolidayWindow("2027-01-03"), "2027-01-08", "2027-01-03 in holiday window must shift +5d to 2027-01-08");
      assert.equal(helper.shiftDateIfInHolidayWindow("2027-01-05"), "2027-01-05", "2027-01-05 outside holiday window must stay unchanged");

      // Verify bids on 2027-01-15 (16d elapsed since 2026-12-30):
      // Without holiday shift -> overdue (>14d); WITH +5d holiday shift -> effective due 2027-01-18 (3d left -> approaching, NOT overdue!)
      const builtJan15 = helper.buildActivityRows("2027-01-15");
      const bidJan15 = builtJan15.rows.find((r) => r.cityId === "kasukabe" && r.layerKey === "bids");
      assert.equal(bidJan15.holidayShiftDays, 5);
      assert.equal(bidJan15.effectiveDueDate, "2027-01-18");
      assert.equal(bidJan15.ageDays, 16);
      assert.equal(bidJan15.daysRemaining, 3);
      assert.equal(bidJan15.alert, "approaching", "Bids on 2027-01-15 must be approaching (not overdue) due to +5d year-end shift");

      // Verify bids on 2027-01-19 (20d elapsed > 19d effective cadence -> overdue!)
      const builtJan19 = helper.buildActivityRows("2027-01-19");
      const bidJan19 = builtJan19.rows.find((r) => r.cityId === "kasukabe" && r.layerKey === "bids");
      assert.equal(bidJan19.daysRemaining, -1);
      assert.equal(bidJan19.alert, "overdue", "Bids on 2027-01-19 must be overdue");

      // Verify 20% threshold rule for plans (183d cadence -> 20% = 36.6d; 30d left > 7d but <= 36.6d -> approaching!)
      // Kasukabe plans oldestRetrievedAt=2026-12-28 -> +183+5=188d -> effectiveDueDate=2027-07-04.
      // On 2027-06-04: daysRemaining=30 -> approaching; on 2027-05-20: daysRemaining=45 -> ok
      const builtJun04 = helper.buildActivityRows("2027-06-04");
      const planJun04 = builtJun04.rows.find((r) => r.cityId === "kasukabe" && r.layerKey === "plans");
      assert.equal(planJun04.effectiveDueDate, "2027-07-04");
      assert.equal(planJun04.daysRemaining, 30);
      assert.equal(planJun04.alert, "approaching", "Plans with 30d remaining (<=20% of 183d) must be approaching");

      const builtMay20 = helper.buildActivityRows("2027-05-20");
      const planMay20 = builtMay20.rows.find((r) => r.cityId === "kasukabe" && r.layerKey === "plans");
      assert.equal(planMay20.daysRemaining, 45);
      assert.equal(planMay20.alert, "ok", "Plans with 45d remaining (>20% of 183d) must be ok");

      // 2027-02-15 scenario (R-02 regression): overdue (red) bids/proposals/council MUST appear above
      // all 18 healthy (ok) plans & budgets even though plans/budgets have higher ageDays (48-49d vs bids 47d)
      actDirectHarness.win.__ACTIVITY_TODAY_OVERRIDE__ = "2027-02-15";
      const builtFeb15 = helper.buildActivityRows("2027-02-15");
      const sortedFeb15 = helper.sortActivityRows(builtFeb15.rows, "priority");
      const alertOrder = { overdue: 0, approaching: 1, unknown: 2, ok: 3 };
      for (let i = 1; i < sortedFeb15.length; i += 1) {
        const prevRank = alertOrder[sortedFeb15[i - 1].alert];
        const currRank = alertOrder[sortedFeb15[i].alert];
        assert.ok(
          prevRank <= currRank,
          `Priority sort must keep overdue->approaching->unknown->ok order at index ${i} (${sortedFeb15[i - 1].alert} before ${sortedFeb15[i].alert})`
        );
        if (prevRank === currRank && sortedFeb15[i - 1].ageDays !== null && sortedFeb15[i].ageDays !== null) {
          assert.ok(
            sortedFeb15[i - 1].ageDays >= sortedFeb15[i].ageDays,
            `Within same alert (${sortedFeb15[i].alert}), ageDays must be descending`
          );
        }
      }
      const lastOverdueIdx = sortedFeb15.map((r) => r.alert).lastIndexOf("overdue");
      const firstHealthyPlanBudgetIdx = sortedFeb15.findIndex(
        (r) => r.alert === "ok" && (r.layerKey === "plans" || r.layerKey === "budgets")
      );
      const healthyPlanBudgetCount = sortedFeb15.filter(
        (r) => r.alert === "ok" && (r.layerKey === "plans" || r.layerKey === "budgets")
      ).length;
      const overdueBidsCount = sortedFeb15.filter((r) => r.alert === "overdue" && r.layerKey === "bids").length;
      assert.equal(healthyPlanBudgetCount, 18, "All 18 plans/budgets rows must be healthy (ok) on 2027-02-15");
      assert.equal(overdueBidsCount, 9, "All 9 bids rows must be overdue (red) on 2027-02-15");
      assert.ok(
        lastOverdueIdx >= 0 && firstHealthyPlanBudgetIdx > lastOverdueIdx,
        `All overdue rows (lastIdx=${lastOverdueIdx}) must appear before healthy plans/budgets (firstIdx=${firstHealthyPlanBudgetIdx})`
      );
      // Verify rendered DOM summary on 2027-02-15 points to an overdue item (not a healthy plan/budget)
      actDirectHarness.doc.querySelector('[data-activity-sort="priority"]').click();
      await actDirectHarness.flushMicrotasks();
      const feb15OldestText = actDirectHarness.doc.querySelector('[data-activity-summary="oldest"]').textContent;
      assert.ok(
        feb15OldestText.includes("最も古い超過項目"),
        `On 2027-02-15 with overdue items, summary card must highlight overdue focus, got: ${feb15OldestText}`
      );
      assert.ok(
        !feb15OldestText.includes("・計画") && !feb15OldestText.includes("・予算"),
        `On 2027-02-15 summary focus must not point to healthy plan/budget, got: ${feb15OldestText}`
      );
    } finally {
      actDirectHarness.cleanup();
    }

    // 3. Ledger fetch failure -> council rows show 未確認 (never fabricated date) + retry button recovers
    let failLedger = true;
    const actErrHarness = createAppHarness({
      storageMap: new Map(),
      initialHash: "#activity",
      shouldFailFetch: (p) => failLedger && p === "state/collection-ledger.json"
    });
    try {
      await actErrHarness.flushMicrotasks(15);
      const statusBox = actErrHarness.doc.getElementById("activity-ledger-status");
      assert.ok(statusBox && !statusBox.classList.contains("hidden"), "Ledger error notice must be shown when ledger fails");
      const retryBtn = actErrHarness.doc.getElementById("btn-activity-ledger-retry");
      assert.ok(retryBtn, "Retry button must be rendered on ledger error");
      const councilRowsErr = actErrHarness.doc.querySelectorAll('#activity-list [data-activity-row][data-layer="council"]');
      assert.equal(councilRowsErr.length, 9, "All 9 council rows must still render on ledger failure");
      assert.ok(
        councilRowsErr.every((el) => el.getAttribute("data-alert") === "unknown" && el.textContent.includes("未確認")),
        "Council rows must show 未確認 (unknown) when ledger is unavailable"
      );
      // Recover on retry click
      failLedger = false;
      retryBtn.click();
      await actErrHarness.flushMicrotasks(15);
      assert.equal(statusBox.classList.contains("hidden"), true, "Ledger error notice must hide after successful retry");
      const councilRowsOk = actErrHarness.doc.querySelectorAll('#activity-list [data-activity-row][data-layer="council"]');
      assert.ok(
        councilRowsOk.every((el) => el.getAttribute("data-alert") !== "unknown" && el.textContent.includes("2026-12-27")),
        "Council rows must populate dates after retry succeeds"
      );
    } finally {
      actErrHarness.cleanup();
    }
    console.log("PASS [Update Activity #activity]: routing, lazy ledger load, 9x5 rows, filter/sort, holiday shift, 20%/7d thresholds, unknown handling");

    // -----------------------------------------------------------------------
    // Stage 2 & Stage 3: FY selector, Prefecture->Region hierarchy, #companies
    // -----------------------------------------------------------------------
    const win = app.win;
    const shared = win.PublicEyeShared;
    assert.ok(shared, "PublicEyeShared must be available");

    // 1. Fiscal year boundary tests (April 1 boundary & sessionKey fallback)
    assert.equal(shared.getFiscalYearFromDate("2026-03-31"), 2025, "2026-03-31 must belong to FY2025");
    assert.equal(shared.getFiscalYearFromDate("2026-04-01"), 2026, "2026-04-01 must belong to FY2026");
    assert.equal(shared.getFiscalYearFromDate("2026-01-15"), 2025, "2026-01-15 must belong to FY2025");
    assert.equal(shared.getFiscalYearFromDate("2026/04/01"), 2026, "Slash date 2026/04/01 must belong to FY2026");
    assert.equal(shared.getFiscalYearFromDate("2026-03"), 2025, "YYYY-MM 2026-03 must belong to FY2025");
    assert.equal(shared.getFiscalYearFromDate("2026-04"), 2026, "YYYY-MM 2026-04 must belong to FY2026");
    assert.equal(shared.getFiscalYearFromDate(""), null, "Empty date must return null");
    assert.equal(shared.formatFiscalYearLabel(2026), "令和8年度", "FY2026 must format as 令和8年度");
    assert.equal(shared.formatFiscalYearLabel(2020), "令和2年度", "FY2020 must format as 令和2年度");
    assert.equal(
      shared.getCouncilItemFiscalYear({ meetingDate: "", sessionKey: "2026-12" }),
      2026,
      "Council item without meetingDate must fall back to sessionKey"
    );

    // 2. Prefecture -> Region hierarchy grouping (including multi-prefecture ordering)
    const multiPrefGroups = shared.groupCitiesByPrefectureAndRegion([
      { cityId: "c_tokyo", name: "東京テスト市", prefectureCode: "13", prefectureName: "東京都", region: "多摩" },
      { cityId: "c_saitama_a", name: "埼玉A市", prefectureCode: "11", prefectureName: "埼玉県", region: "西部" },
      { cityId: "c_saitama_b", name: "埼玉B市", prefectureCode: "11", prefectureName: "埼玉県", region: "東部" },
      { cityId: "c_saitama_c", name: "埼玉C市", prefectureCode: "11", prefectureName: "埼玉県", region: "西部" }
    ]);
    assert.equal(multiPrefGroups.length, 2, "Must group into 2 prefectures");
    assert.equal(multiPrefGroups[0].prefectureCode, "11", "Prefecture groups must be ordered by prefectureCode asc");
    assert.equal(multiPrefGroups[1].prefectureCode, "13");
    assert.equal(multiPrefGroups[0].cityCount, 3);
    assert.deepEqual(
      Array.from(multiPrefGroups[0].regions, (r) => r.region),
      ["西部", "東部"],
      "Regions within prefecture must preserve existing city appearance order"
    );
    assert.deepEqual(
      Array.from(multiPrefGroups[0].regions[0].cities, (c) => c.cityId),
      ["c_saitama_a", "c_saitama_c"],
      "Cities within region must preserve existing city order"
    );

    // 3. Home hierarchy DOM & FY selector + hash restoration
    doc.querySelector('[data-tab="home"]').click();
    await app.flushMicrotasks();
    const prefSections = doc.querySelectorAll("#home-city-grid [data-pref-group]");
    assert.equal(prefSections.length, 1, "Live data has 1 prefecture group (Saitama)");
    assert.equal(prefSections[0].getAttribute("data-pref-group"), "11");
    assert.ok(prefSections[0].textContent.includes("埼玉県"), "Prefecture heading must include 埼玉県");
    assert.ok(prefSections[0].textContent.includes("9自治体"), "Prefecture heading must include 9自治体");
    const regionSections = prefSections[0].querySelectorAll("[data-region-group]");
    assert.deepEqual(
      Array.from(regionSections).map((el) => el.getAttribute("data-region-group")),
      ["東部", "県央", "西部", "川越比企"],
      "Saitama regions must follow existing city order"
    );
    assert.equal(doc.querySelectorAll("#home-city-grid [data-city-card]").length, 9, "All 9 city cards must render");

    // Default FY is 全年度 matching live counts (939 / 39 / 844)
    assert.equal(doc.querySelector("#home-fy-bar [data-home-fy]"), null, "Home FY chips must be replaced by select dropdown");
    const fyLabel = doc.querySelector('#home-fy-bar label[for="home-fy-select"]');
    const fySelect = doc.getElementById("home-fy-select");
    assert.ok(fyLabel && fySelect && fySelect.tagName === "SELECT", "Home FY bar must render associated label and select");
    assert.equal(fySelect.value, "", "Default FY select value must be empty (全年度)");
    const allFyOpt = fySelect.querySelector('option[value=""]');
    assert.ok(allFyOpt && allFyOpt.textContent === "全年度" && allFyOpt.hasAttribute("selected"), "Default FY option must be 全年度");
    const homeSumAllText = doc.getElementById("home-summary").textContent;
    assert.ok(homeSumAllText.includes("議会 939件"), `Default home must show 議会 939件, got: ${homeSumAllText}`);
    assert.ok(homeSumAllText.includes("仮説 39件"), `Default home must show 仮説 39件, got: ${homeSumAllText}`);
    assert.ok(homeSumAllText.includes("入札 844件"), `Default home must show 入札 844件, got: ${homeSumAllText}`);

    // Select FY2026 option -> filters council & bids, keeps proposals with explicit 全期間/年度対象外 note, updates hash
    const fy2026Opt = fySelect.querySelector('option[value="2026"]');
    assert.ok(fy2026Opt && fy2026Opt.textContent.includes("令和8年度"), "FY2026 option must display 令和8年度");
    fySelect.value = "2026";
    fySelect.dispatchEvent({ type: "change", bubbles: true });
    await app.flushMicrotasks();
    assert.equal(win.location.hash, "#home?fy=2026", "Selecting FY2026 must update hash to #home?fy=2026");
    const fySelectAfter2026 = doc.getElementById("home-fy-select");
    assert.equal(fySelectAfter2026.value, "2026", "Re-rendered FY select must keep 2026 selected");
    const homeSumFyText = doc.getElementById("home-summary").textContent;
    assert.ok(homeSumFyText.includes("議会 736件"), `FY2026 home must show 議会 736件, got: ${homeSumFyText}`);
    assert.ok(homeSumFyText.includes("入札 178件"), `FY2026 home must show 入札 178件, got: ${homeSumFyText}`);
    assert.ok(homeSumFyText.includes("仮説 39件"), "FY2026 home must preserve all 39 proposals");
    assert.ok(
      doc.getElementById("home-fy-note").textContent.includes("年度対象外"),
      "FY filtered home must explicitly note that proposals/plans/budgets are not FY-scoped"
    );

    // Direct load with #home?fy=2025 restores FY selection on reload/share
    const fyReloadHarness = createAppHarness({
      storageMap: new Map(),
      initialHash: "#home?fy=2025"
    });
    try {
      await fyReloadHarness.flushMicrotasks(15);
      const fy2025Select = fyReloadHarness.doc.getElementById("home-fy-select");
      assert.ok(fy2025Select && fy2025Select.value === "2025", "#home?fy=2025 must restore 2025 select value");
      const fy2025Opt = fy2025Select.querySelector('option[value="2025"]');
      assert.ok(fy2025Opt && fy2025Opt.hasAttribute("selected") && fy2025Opt.textContent.includes("令和7年度"), "#home?fy=2025 must restore 令和7年度 selection");
      const sum2025 = fyReloadHarness.doc.getElementById("home-summary").textContent;
      assert.ok(sum2025.includes("議会 203件"), `FY2025 must show 議会 203件, got: ${sum2025}`);
      assert.ok(sum2025.includes("入札 133件"), `FY2025 must show 入札 133件, got: ${sum2025}`);
    } finally {
      fyReloadHarness.cleanup();
    }

    // 4. Stage 3: Companies view (#companies) aggregation, routing, search, sort, pagination, drill-down
    const liveBidsData = win.PublicEyeApp.state.data.bids;
    const aggregatedLive = shared.aggregateCompaniesFromBids(liveBidsData.items);
    const totalWins = aggregatedLive.reduce((acc, c) => acc + c.winCount, 0);
    assert.equal(totalWins, 844, `Sum of aggregated company wins must equal 844, got ${totalWins}`);
    assert.ok(aggregatedLive.length > 50, `Live data should have >50 unique winners for pagination test, got ${aggregatedLive.length}`);

    // Verify unknown/blank winner handling explicitly preserves total count
    const aggWithBlank = shared.aggregateCompaniesFromBids([
      { winner: "株式会社テスト", cityId: "ageo", category: "物品", openDate: "2026-12-01", verificationStatus: "VERIFIED" },
      { winner: "", cityId: "ageo", category: "工事", openDate: "2026-12-02", verificationStatus: "UNVERIFIED" }
    ]);
    assert.equal(aggWithBlank.reduce((acc, c) => acc + c.winCount, 0), 2, "Blank winner must be counted in total");
    assert.ok(aggWithBlank.some((c) => c.isUnknownWinner && c.winner === "（落札者未記載）"), "Blank winner must be labeled （落札者未記載）");

    // Navigate from #bids -> #companies without adding a new tab or extra fetch
    const fetchedBeforeCompanies = app.fetchedUrls ? app.fetchedUrls.length : 0;
    doc.querySelector('[data-tab="bids"]').click();
    await app.flushMicrotasks();
    const bidsToCompBtn = doc.getElementById("btn-bids-to-companies");
    assert.ok(bidsToCompBtn, "Bids view must have link to #companies");
    bidsToCompBtn.click();
    await app.flushMicrotasks();
    assert.equal(win.location.hash, "#companies", "Clicking bids->companies link must navigate to #companies");
    assert.equal(doc.getElementById("view-companies").classList.contains("hidden"), false, "#view-companies must be visible");
    assert.equal(doc.querySelectorAll('#desktop-nav [data-tab]').length, 5, "Desktop nav must remain 5 tabs (no new tab)");
    assert.equal(doc.querySelectorAll('#mobile-nav [data-tab]').length, 5, "Mobile nav must remain 5 tabs (no new tab)");
    if (app.fetchedUrls) {
      assert.equal(app.fetchedUrls.length, fetchedBeforeCompanies, "#companies must not trigger additional network fetches");
    }
    const compNoticeText = doc.getElementById("companies-notice-card").textContent;
    assert.ok(compNoticeText.includes("応札者") && compNoticeText.includes("対象外"), "Must state participants are excluded");
    assert.ok(compNoticeText.includes("合算は行っていません"), "Must state amounts are not summed");
    assert.ok(compNoticeText.includes("UNVERIFIED"), "Must state UNVERIFIED records are included");
    assert.equal(doc.querySelector("#view-companies textarea"), null, "Companies view must not have internal memo field");

    // Pagination: initial 50 cards, clicking more adds next 50
    const initialCompCards = doc.querySelectorAll("#companies-list [data-company-card]");
    assert.equal(initialCompCards.length, 50, "Companies view must paginate at 50 items");
    const compMoreBtn = doc.getElementById("btn-companies-more");
    assert.ok(compMoreBtn && !doc.getElementById("companies-more-wrap").classList.contains("hidden"), "More button must be visible");
    compMoreBtn.click();
    await app.flushMicrotasks();
    assert.equal(doc.querySelectorAll("#companies-list [data-company-card]").length, 100, "Clicking more must show 100 companies");

    // Sort by latest open date
    doc.querySelector('[data-companies-sort="latest"]').click();
    await app.flushMicrotasks();
    assert.equal(win.location.hash, "#companies?sort=latest", "Sorting by latest must sync hash");

    // Search company and click through to #bids?q=<company>
    const topCompany = aggregatedLive[0].winner;
    const compQ = doc.getElementById("companies-q");
    compQ.value = topCompany;
    doc.getElementById("companies-filter-form").dispatchEvent({ type: "submit", preventDefault() {} });
    await app.flushMicrotasks();
    const firstCompDrillBtn = doc.querySelector('#companies-list [data-nav-hash]');
    assert.ok(firstCompDrillBtn, "Company card must have drill-down button to #bids");
    firstCompDrillBtn.click();
    await app.flushMicrotasks();
    assert.ok(win.location.hash.startsWith("#bids?q="), `Tapping company must navigate to #bids?q=..., got: ${win.location.hash}`);
    assert.equal(doc.getElementById("view-bids").classList.contains("hidden"), false, "Bids view must become visible after company tap");
    assert.equal(doc.getElementById("bid-q").value, topCompany, "Bid search query must be populated with tapped company name");

    // Maintenance entry point to #companies
    doc.querySelector('[data-tab="maintenance"]').click();
    await app.flushMicrotasks();
    const maintToCompBtn = doc.getElementById("btn-maint-to-companies");
    assert.ok(maintToCompBtn, "Maintenance tab must have link to #companies");
    maintToCompBtn.click();
    await app.flushMicrotasks();
    assert.equal(win.location.hash, "#companies");
    assert.ok(doc.getElementById("btn-companies-back").textContent.includes("点検タブ"), "Back button from maintenance must say 点検タブ");
    console.log("PASS [Stage 2 & 3]: FY boundary, prefecture->region hierarchy, #home?fy=..., #companies aggregation/search/sort/paging/drill-down");

    // -----------------------------------------------------------------------
    // Invariant check: C-2 NOT implemented & 検討≠実施決定 preserved
    // -----------------------------------------------------------------------
    assert.equal(doc.querySelector("[data-client-mode]"), null, "C-2 client mode must NOT be implemented");
    doc.querySelector('[data-tab="council"]').click();
    await app.flushMicrotasks();
    assert.ok(
      doc.getElementById("council-list").textContent.includes("検討（実施決定ではない）"),
      "'検討（実施決定ではない）' display must be preserved"
    );
    console.log("PASS [Invariants]: C-2 excluded, '検討（実施決定ではない）' preserved, msl_v254_* keys intact");
  } finally {
    app.cleanup();
  }
}

await runServiceWorkerTests();
await runUiTests();
console.log("ALL CRITICAL FIX SIMULATIONS PASSED");
