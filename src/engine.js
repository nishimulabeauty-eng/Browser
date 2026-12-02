"use strict";
// Runs the real browser (headless Chromium) on the server and exposes it as
// a set of tabs: navigate, stream the picture, and pass input through.

const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { resolveInput, isHttpUrl } = require("./urls");
const { workingSetMB } = require("./config");

const NOOP = () => {};

// Chromium is started with only these variables, so secrets held by the
// server (access code, Firebase key) are not handed to the browser process.
const CHILD_ENV_KEYS = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP",
  "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_DATA_DIRS",
  "FONTCONFIG_PATH", "FONTCONFIG_FILE", "LD_LIBRARY_PATH", "CHROMIUM_NO_DEV_SHM",
  "SystemRoot", "SYSTEMROOT", "windir", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "ProgramFiles", "ProgramData",
];

const CAST_RETRY_MS = 250;
const CAST_RETRY_LIMIT = 40;
const PROBE_DELAY_MS = 220;
const WATCHDOG_MS = 8000;
const TITLE_POLL_MS = 4000;
const FAVICON_MAX_CHARS = 90000;

const MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
const MOUSE_BUTTONS = ["left", "middle", "right", "back", "forward"];

// Finds the page's text boxes so a touch device can open its keyboard on the
// first tap, and reports whether one of them has focus.
const PROBE_SCRIPT = `(() => {
  const editable = (el) => {
    if (!el || el.disabled || el.readOnly) return false;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") return !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/i.test(el.type);
    return el.isContentEditable === true;
  };
  const found = [];
  for (const el of document.querySelectorAll('input,textarea,[contenteditable]')) {
    if (found.length >= 400) break;
    if (!editable(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    const away = Math.max(0, -r.bottom, r.top - innerHeight) + Math.max(0, -r.right, r.left - innerWidth);
    // Positions are relative to the whole document, so they stay right while the page scrolls.
    found.push([away, Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)]);
  }
  found.sort((a, b) => a[0] - b[0]);
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  const focus = a && a.tagName === "IFRAME" ? "frame" : editable(a) ? "field" : "none";
  return { rects: found.slice(0, 80).map((f) => f.slice(1)), focus };
})()`;

const SELECTION_SCRIPT = `(() => {
  const a = document.activeElement;
  try {
    if (a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT") && a.type !== "password" && typeof a.selectionStart === "number") {
      return a.value.substring(a.selectionStart, a.selectionEnd);
    }
  } catch (e) {}
  return String(getSelection());
})()`;

const KEEP_FOCUS_VISIBLE_SCRIPT = `(() => {
  const a = document.activeElement;
  if (!a || a === document.body) return;
  const r = a.getBoundingClientRect();
  if (r.bottom > innerHeight || r.top < 0) a.scrollIntoView({ block: "center", inline: "nearest" });
})()`;

const FAVICON_SCRIPT = `(async () => {
  const link = [...document.querySelectorAll('link[rel~="icon" i]')].find((l) => l.href);
  const href = link ? link.href : location.origin + "/favicon.ico";
  const res = await fetch(href, { credentials: "omit", cache: "force-cache" });
  if (!res.ok) return "";
  const blob = await res.blob();
  if (blob.size === 0 || blob.size > 60000) return "";
  const type = blob.type.startsWith("image/") ? blob.type.split(";")[0] : "image/x-icon";
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return "data:" + type + ";base64," + btoa(bin);
})()`;

// Draws one character per script and compares it with what an unknown
// character looks like, to learn which languages this server can display.
const TEXT_SUPPORT_SCRIPT = `(() => {
  const c = document.createElement("canvas");
  c.width = 48;
  c.height = 48;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.font = "30px sans-serif";
  g.textBaseline = "top";
  const ink = (ch) => {
    g.clearRect(0, 0, 48, 48);
    g.fillText(ch, 4, 4);
    return g.getImageData(0, 0, 48, 48).data.join("");
  };
  const blank = ink(" ");
  const boxes = [ink("\\u0378"), ink("\\uFFFF"), ink("\\u{10FFFD}")];
  const has = (ch) => {
    const drawn = ink(ch);
    return drawn !== blank && !boxes.includes(drawn);
  };
  return { Latin: has("a"), Chinese: has("\\u4e2d"), Japanese: has("\\u306e"), Korean: has("\\ud55c"), Arabic: has("\\u0639"), Hebrew: has("\\u05e9"), Thai: has("\\u0e01"), Hindi: has("\\u0915"), emoji: has("\\u{1F600}") };
})()`;

const EXTRA_FONTS_DIR = path.join(__dirname, "..", ".cache", "fonts");

/**
 * If scripts/install-fonts.js downloaded extra fonts, writes a fontconfig file
 * that adds them to the system's own fonts and returns its path.
 */
function extraFontsConfig() {
  if (process.platform !== "linux" || process.env.FONTCONFIG_FILE || process.env.FONTCONFIG_PATH) return null;
  let fonts = [];
  try {
    fonts = fs.readdirSync(EXTRA_FONTS_DIR).filter((name) => /\.(ttf|otf|ttc)$/i.test(name));
  } catch {}
  if (fonts.length === 0) return null;
  const xml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const file = path.join(os.tmpdir(), "turtle-browser-fonts.conf");
  fs.writeFileSync(
    file,
    `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <dir>/usr/share/fonts</dir>
  <dir>/usr/local/share/fonts</dir>
  <dir prefix="xdg">fonts</dir>
  <dir>~/.fonts</dir>
  <dir>${xml(EXTRA_FONTS_DIR)}</dir>
  <cachedir>${xml(path.join(os.tmpdir(), "turtle-browser-fontconfig"))}</cachedir>
</fontconfig>
`
  );
  return file;
}

function clamp(n, min, max) {
  n = Number(n);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Names that look like they hold a secret, whatever the platform.
const SECRET_ENV = /^(ACCESS_CODE|SESSION_SECRET|FIREBASE_.*|.*(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY))$/i;

function childEnv() {
  const env = {};
  if (process.platform === "win32") {
    // Windows programs rely on many system variables to start at all, so
    // there everything is passed on except what looks like a secret.
    for (const [key, value] of Object.entries(process.env)) {
      if (!SECRET_ENV.test(key)) env[key] = value;
    }
    return env;
  }
  for (const key of CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function describeLaunchError(err) {
  const text = String((err && err.message) || err);
  if (/Could not find (Chrome|Chromium)|executable doesn't exist|Browser was not found/i.test(text)) {
    return "The Chromium browser is not installed on the server. Run the install step again (it downloads Chromium), or set CHROMIUM_PATH to a Chrome/Chromium program.";
  }
  if (/error while loading shared libraries|cannot open shared object/i.test(text)) {
    const lib = text.match(/(lib[\w.+-]+\.so[\w.]*)/);
    return "Chromium could not start because the server is missing a system library" + (lib ? " (" + lib[1] + ")" : "") + ".";
  }
  return "The browser engine could not start: " + text.split("\n")[0].slice(0, 300);
}

class Engine extends EventEmitter {
  constructor({ config, guard, proxy, store, log = console }) {
    super();
    this.config = config;
    this.guard = guard;
    this.proxy = proxy;
    this.store = store;
    this.log = log;

    this.tabs = new Map();
    this.nextId = 1;
    this.browser = null;
    this.browserSession = null;
    this.launching = null;
    this.sparePage = null;
    this.profileDir = null;
    this.state = "stopped"; // stopped | starting | ready | error
    this.error = "";
    this.userAgents = null;
    this.textSupport = null;
    this.locale = { languages: "", timezone: "" };

    this.clientCount = 0;
    this.idleTimer = null;
    this.watchdogTimer = null;
    this.titleTimer = null;
    this.changeTimer = null;
    this.crashTimes = [];
    this.lastMemoryWarning = 0;
    this.faviconCache = new Map();
  }

  // ---------------------------------------------------------------- tabs

  restoreTabs() {
    for (const saved of this.store.get("tabs") || []) {
      if (this.tabs.size >= this.config.maxTabs) break;
      const tab = this._newTab();
      tab.url = saved.url;
      tab.title = saved.title || "";
    }
  }

  _newTab() {
    const tab = {
      id: this.nextId++,
      url: "",
      title: "",
      favicon: "",
      loading: false,
      canBack: false,
      canForward: false,
      error: null,
      crashed: false,
      popup: false,
      closed: false,
      page: null,
      cdp: null,
      opening: null,
      mainFrameId: null,
      viewers: new Set(),
      viewport: { w: 1280, h: 720, scale: 1, touch: false, mobile: false, quality: this.config.jpegQuality },
      casting: false,
      castRetry: null,
      castRetries: 0,
      probeTimer: null,
      dialog: null,
      lastNavError: "",
      navSeq: 0,
      queue: Promise.resolve(),
      lastActive: Date.now(),
    };
    this.tabs.set(tab.id, tab);
    return tab;
  }

  get(id) {
    return this.tabs.get(Number(id)) || null;
  }

  stateOf(tab) {
    if (tab.crashed) return "crashed";
    if (!tab.url && !tab.popup) return "empty";
    return tab.page ? "live" : "asleep";
  }

  snapshot(tab) {
    return {
      id: tab.id,
      url: tab.url,
      title: tab.title,
      favicon: tab.favicon,
      loading: tab.loading,
      canBack: tab.canBack,
      canForward: tab.canForward,
      state: this.stateOf(tab),
      error: tab.error,
    };
  }

  list() {
    return [...this.tabs.values()].map((tab) => this.snapshot(tab));
  }

  _changed() {
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      this.emit("tabs");
      const open = [...this.tabs.values()].filter((t) => isHttpUrl(t.url)).map((t) => ({ url: t.url, title: t.title }));
      const saved = this.store.get("tabs") || [];
      if (JSON.stringify(open) !== JSON.stringify(saved)) this.store.set("tabs", open);
    }, 40);
  }

  createTab() {
    if (this.tabs.size >= this.config.maxTabs) return null;
    const tab = this._newTab();
    this._changed();
    return tab;
  }

  closeTab(tab) {
    if (tab.closed) return;
    tab.closed = true;
    this.tabs.delete(tab.id);
    clearTimeout(tab.castRetry);
    clearTimeout(tab.probeTimer);
    const page = tab.page;
    tab.page = null;
    tab.cdp = null;
    tab.casting = false;
    if (page) page.close().catch(NOOP);
    this.emit("closed", tab);
    this._changed();
  }

  // ------------------------------------------------------------- browser

  _setState(state, error = "") {
    this.state = state;
    this.error = error;
    this.emit("state");
  }

  ensureBrowser() {
    if (this.browser) return Promise.resolve(this.browser);
    if (!this.launching) {
      this._setState("starting");
      this.launching = this._launch().then(
        (browser) => {
          this.launching = null;
          this.browser = browser;
          this._setState("ready");
          this._armIdleTimer();
          return browser;
        },
        (err) => {
          this.launching = null;
          this.log.error("[engine] launch failed:", err && err.message);
          this._setState("error", describeLaunchError(err));
          throw err;
        }
      );
    }
    return this.launching;
  }

  _launchArgs(proxyPort) {
    const disabled = ["Translate", "MediaRouter", "OptimizationHints", "AutofillServerCommunication", "InterestFeedContentSuggestions"];
    const args = [
      `--proxy-server=http://127.0.0.1:${proxyPort}`,
      // Send even localhost requests through the proxy, where they are refused.
      "--proxy-bypass-list=<-loopback>",
      // Chromium never looks names up itself; only the proxy does.
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-smooth-scrolling",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-breakpad",
      "--lang=en-US",
      "--window-size=1280,720",
    ];
    if (this.config.lowPower) {
      // Fewer helper processes: fits small cloud instances.
      args.push("--renderer-process-limit=2", "--disable-site-isolation-trials", "--disk-cache-size=67108864");
      disabled.push("IsolateOrigins", "site-per-process", "BackForwardCache");
    }
    args.push("--disable-features=" + disabled.join(","));
    args.push(...(this.config.chromiumArgs || []));
    return args;
  }

  async _launch() {
    const started = Date.now();
    // Same folder that .puppeteerrc.cjs downloads the browser into, so it is
    // found no matter which directory the server was started from.
    if (!process.env.PUPPETEER_CACHE_DIR) process.env.PUPPETEER_CACHE_DIR = path.join(__dirname, "..", ".cache", "puppeteer");
    const puppeteer = require("puppeteer");
    const proxyPort = await this.proxy.listen();
    this.profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turtle-profile-"));

    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const mode = this.config.chromiumSandbox;
    const attempts = mode === "off" || (mode !== "on" && isRoot) ? [false] : mode === "on" ? [true] : [true, false];

    const env = childEnv();
    try {
      const fontsConfig = extraFontsConfig();
      if (fontsConfig) env.FONTCONFIG_FILE = fontsConfig;
    } catch (err) {
      this.log.warn("[engine] could not set up the extra fonts:", err.message);
    }

    let browser = null;
    let sandboxed = false;
    let lastError = null;
    for (const sandbox of attempts) {
      const args = this._launchArgs(proxyPort);
      if (!sandbox) args.push("--no-sandbox");
      try {
        browser = await puppeteer.launch({
          headless: "shell",
          pipe: true,
          defaultViewport: null,
          userDataDir: this.profileDir,
          executablePath: this.config.chromiumPath || undefined,
          ignoreDefaultArgs: ["--enable-automation", "--hide-scrollbars"],
          args,
          env,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          protocolTimeout: 60000,
        });
        sandboxed = sandbox;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!browser) throw lastError;

    browser.on("disconnected", () => this._onBrowserGone(browser));

    const session = await browser.target().createCDPSession();
    this.browserSession = session;
    session.on("Browser.downloadWillBegin", (e) => {
      this.emit("toast", { text: "Downloads are not supported yet" + (e.suggestedFilename ? ": " + String(e.suggestedFilename).slice(0, 80) : "") });
    });
    await session.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true }).catch(NOOP);

    const version = await browser.version();
    const full = (version.split("/")[1] || "0").trim();
    const major = full.split(".")[0];
    const platform = { linux: "Linux", darwin: "macOS", win32: "Windows" }[process.platform] || "Linux";
    const brands = [{ brand: "Chromium", version: major }, { brand: "Not_A Brand", version: "24" }];
    const metadata = { brands, fullVersion: full, platformVersion: "", architecture: "x86", model: "", bitness: "64", wow64: false };
    this.userAgents = {
      desktop: {
        userAgent: (await browser.userAgent()).replace("HeadlessChrome", "Chrome"),
        userAgentMetadata: { ...metadata, platform, mobile: false },
      },
      mobile: {
        userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
        userAgentMetadata: { ...metadata, platform: "Android", architecture: "", mobile: true },
      },
    };

    const pages = await browser.pages();
    this.sparePage = pages[0] || null;

    clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => this._watchMemory(), WATCHDOG_MS);
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();
    clearInterval(this.titleTimer);
    this.titleTimer = setInterval(() => {
      for (const tab of this.tabs.values()) {
        if (tab.page && tab.viewers.size && !tab.loading) this._refreshHistory(tab, false);
      }
    }, TITLE_POLL_MS);
    if (this.titleTimer.unref) this.titleTimer.unref();

    this.log.log(`[engine] ${version} started in ${Date.now() - started} ms (sandbox ${sandboxed ? "on" : "off"}, ${this.config.lowPower ? "low-power" : "standard"} mode)`);
    this._logTextSupport();
    return browser;
  }

  // Pages are drawn on the server, so its fonts decide which languages show
  // up as text and which as empty boxes. Logged once per start.
  async _logTextSupport() {
    const page = this.sparePage;
    if (!page || this.textSupport) return;
    try {
      this.textSupport = await page.evaluate(TEXT_SUPPORT_SCRIPT);
      const missing = Object.keys(this.textSupport).filter((script) => !this.textSupport[script]);
      this.log.log(
        "[engine] this server can display: " + (Object.keys(this.textSupport).filter((script) => this.textSupport[script]).join(", ") || "no text at all") +
          (missing.length ? ". NO fonts for: " + missing.join(", ") + " (run the install step again to download them)" : "")
      );
    } catch {}
  }

  _detachAll() {
    this.sparePage = null;
    this.browserSession = null;
    clearInterval(this.watchdogTimer);
    clearInterval(this.titleTimer);
    for (const tab of this.tabs.values()) {
      clearTimeout(tab.castRetry);
      clearTimeout(tab.probeTimer);
      tab.page = null;
      tab.cdp = null;
      tab.casting = false;
      tab.loading = false;
      tab.dialog = null;
    }
  }

  _removeProfile() {
    const dir = this.profileDir;
    this.profileDir = null;
    if (dir) fs.promises.rm(dir, { recursive: true, force: true }).catch(NOOP);
  }

  async stopBrowser(reason = "stop") {
    clearTimeout(this.idleTimer);
    if (this.launching) await this.launching.catch(NOOP);
    const browser = this.browser;
    if (!browser) return;
    this.browser = null;
    this._detachAll();
    try {
      await browser.close();
    } catch {}
    this._removeProfile();
    this.log.log(`[engine] browser stopped (${reason})`);
    this._setState("stopped");
    this._changed();
  }

  _onBrowserGone(browser) {
    if (this.browser !== browser) return; // we stopped it ourselves
    this.browser = null;
    this._detachAll();
    this._removeProfile();
    this.log.error("[engine] the browser process ended unexpectedly");

    const now = Date.now();
    this.crashTimes = this.crashTimes.filter((t) => now - t < 120000);
    this.crashTimes.push(now);
    if (this.crashTimes.length >= 3) {
      this._setState("error", "The browser engine keeps stopping. The server is probably out of memory: close some tabs or try a lighter site.");
    } else {
      this._setState("stopped");
      for (const tab of this.tabs.values()) {
        if (tab.viewers.size && tab.url) this._wake(tab);
      }
    }
    this._changed();
  }

  setClientCount(count) {
    this.clientCount = count;
    this._armIdleTimer();
  }

  // The browser is shut down after nobody has been connected for a while,
  // which frees its memory. Tabs stay in the list and reload when revisited.
  _armIdleTimer() {
    clearTimeout(this.idleTimer);
    if (this.clientCount > 0 || !(this.browser || this.launching)) return;
    this.idleTimer = setTimeout(() => this.stopBrowser("idle"), this.config.idleShutdownMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  _liveTabs() {
    return [...this.tabs.values()].filter((t) => t.page);
  }

  _sleepCandidate(except) {
    return this._liveTabs()
      .filter((t) => t !== except && t.viewers.size === 0)
      .sort((a, b) => a.lastActive - b.lastActive)[0];
  }

  _makeRoom(forTab) {
    while (this._liveTabs().filter((t) => t !== forTab).length >= this.config.maxLiveTabs) {
      const victim = this._sleepCandidate(forTab);
      if (!victim) break;
      this.sleep(victim);
    }
  }

  _watchMemory() {
    if (!this.browser) return;
    const used = workingSetMB();
    if (used === null) return;
    const limit = this.config.memoryMB;
    if (used < limit * 0.82) return;
    const victim = this._sleepCandidate(null);
    if (victim) {
      this.log.log(`[engine] memory ${used}/${limit} MB: putting background tab ${victim.id} to sleep`);
      this.sleep(victim);
    } else if (used > limit * 0.93 && Date.now() - this.lastMemoryWarning > 60000) {
      this.lastMemoryWarning = Date.now();
      this.emit("toast", { text: "The server is almost out of memory. This page may crash." });
    }
  }

  /** Closes a tab's page but keeps the tab; it reloads when opened again. */
  sleep(tab) {
    const page = tab.page;
    if (!page) return;
    clearTimeout(tab.castRetry);
    tab.page = null;
    tab.cdp = null;
    tab.casting = false;
    tab.loading = false;
    tab.dialog = null;
    page.close().catch(NOOP);
    this._changed();
  }

  // --------------------------------------------------------------- pages

  _ensurePage(tab) {
    if (tab.page) return Promise.resolve(tab.page);
    if (!tab.opening) {
      tab.opening = (async () => {
        const browser = await this.ensureBrowser();
        this._makeRoom(tab);
        let page = this.sparePage;
        this.sparePage = null;
        if (!page || page.isClosed()) page = await browser.newPage();
        if (tab.closed) {
          page.close().catch(NOOP);
          throw new Error("tab was closed");
        }
        await this._attach(tab, page);
        return page;
      })().finally(() => {
        tab.opening = null;
      });
    }
    return tab.opening;
  }

  async _attach(tab, page) {
    const cdp = await page.createCDPSession();
    tab.page = page;
    tab.cdp = cdp;
    tab.crashed = false;
    tab.casting = false;
    tab.mainFrameId = null;
    const current = () => tab.page === page;

    cdp.on("Page.screencastFrame", (frame) => {
      cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(NOOP);
      if (current() && tab.casting) this.emit("frame", tab, frame.data, frame.metadata || {});
    });

    cdp.on("Page.frameStartedLoading", ({ frameId }) => {
      if (!current() || (tab.mainFrameId && frameId !== tab.mainFrameId)) return;
      tab.loading = true;
      this._changed();
    });

    cdp.on("Page.domContentEventFired", () => {
      if (current()) this._refreshHistory(tab);
    });

    cdp.on("Page.frameStoppedLoading", ({ frameId }) => {
      if (!current() || (tab.mainFrameId && frameId !== tab.mainFrameId)) return;
      tab.loading = false;
      this._refreshHistory(tab);
      this._loadFavicon(tab);
      this._scheduleProbe(tab);
      this._changed();
    });

    cdp.on("Page.frameNavigated", ({ frame }) => {
      if (!current() || frame.parentId) return;
      tab.mainFrameId = frame.id;
      if (frame.unreachableUrl) {
        tab.url = frame.unreachableUrl;
        tab.title = "";
        tab.favicon = "";
        tab.error = this._describeError(tab.lastNavError, frame.unreachableUrl);
      } else {
        const url = frame.url + (frame.urlFragment || "");
        if (url === "about:blank" && !tab.url) return;
        if (originOf(url) !== originOf(tab.url)) tab.favicon = this.faviconCache.get(originOf(url)) || "";
        tab.url = url;
        tab.error = null;
        if (isHttpUrl(url)) this.store.addHistory(url, "");
      }
      tab.lastNavError = "";
      this._refreshHistory(tab);
      this._changed();
    });

    cdp.on("Page.navigatedWithinDocument", ({ frameId, url }) => {
      if (!current() || (tab.mainFrameId && frameId !== tab.mainFrameId)) return;
      tab.url = url;
      if (isHttpUrl(url)) this.store.addHistory(url, "");
      this._refreshHistory(tab);
      setTimeout(() => current() && this._refreshHistory(tab), 700);
      this._changed();
    });

    cdp.on("Page.javascriptDialogOpening", (d) => {
      if (!current()) return;
      if (d.type === "beforeunload" || tab.viewers.size === 0) {
        cdp.send("Page.handleJavaScriptDialog", { accept: d.type === "beforeunload" }).catch(NOOP);
        return;
      }
      tab.dialog = { kind: d.type, message: String(d.message || "").slice(0, 2000), value: String(d.defaultPrompt || "").slice(0, 2000) };
      this.emit("dialog", tab);
    });

    cdp.on("Page.javascriptDialogClosed", () => {
      if (!current() || !tab.dialog) return;
      tab.dialog = null;
      this.emit("dialog", tab);
    });

    page.on("popup", (popup) => {
      if (popup) this._adoptPopup(tab, popup);
    });
    page.on("error", () => this._onCrash(tab, page));
    page.once("close", () => {
      // The page closed itself (window.close()).
      if (current() && !tab.closed) this.closeTab(tab);
    });
    page.on("requestfailed", (request) => {
      try {
        if (current() && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
          const failure = request.failure();
          if (failure) tab.lastNavError = failure.errorText;
        }
      } catch {}
    });

    const [, tree] = await Promise.all([
      cdp.send("Page.enable"),
      cdp.send("Page.getFrameTree"),
      cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
      this._applyIdentity(tab),
      this._applyViewport(tab),
    ]);
    if (!current()) return;
    if (!tab.mainFrameId) tab.mainFrameId = tree.frameTree.frame.id;
    if (tab.viewers.size) this._startCast(tab);
    this._refreshHistory(tab);
  }

  async _adoptPopup(opener, page) {
    if (opener.closed || this.tabs.size >= this.config.maxTabs) {
      page.close().catch(NOOP);
      if (!opener.closed) this.emit("toast", { text: "Tab limit reached. Close a tab to open new ones.", tab: opener });
      return;
    }
    const tab = this._newTab();
    tab.popup = true;
    tab.viewport = { ...opener.viewport };
    const url = page.url();
    tab.url = url === "about:blank" ? "" : url;
    tab.loading = true;
    try {
      await this._attach(tab, page);
      const ready = await page.evaluate(() => document.readyState).catch(() => "complete");
      if (ready === "complete") {
        tab.loading = false;
        this._loadFavicon(tab);
      }
    } catch {
      this.closeTab(tab);
      return;
    }
    this.emit("popup", tab, opener);
    this._changed();
  }

  _onCrash(tab, page) {
    if (tab.page !== page) return;
    this.log.error(`[engine] tab ${tab.id} crashed`);
    tab.page = null;
    tab.cdp = null;
    tab.casting = false;
    tab.loading = false;
    tab.dialog = null;
    tab.crashed = true;
    page.close().catch(NOOP);
    this._changed();
  }

  _describeError(code, url) {
    return { code: code || "net::ERR_FAILED", reason: this.guard.reasonFor(hostOf(url)) || "" };
  }

  // Reads back/forward availability and the page title from Chromium's own
  // history. (Headless Chromium sends no event when a page sets its title.)
  async _refreshHistory(tab, retry = true) {
    const cdp = tab.cdp;
    if (!cdp) return;
    let history;
    try {
      history = await cdp.send("Page.getNavigationHistory");
    } catch {
      // Refused for a moment while a navigation swaps pages.
      if (retry && tab.cdp === cdp) setTimeout(() => this._refreshHistory(tab, false), 200);
      return;
    }
    if (tab.cdp !== cdp) return;
    const index = history.currentIndex;
    const entry = history.entries[index];
    const previous = history.entries[index - 1];
    const canBack = Boolean(previous) && previous.url !== "about:blank";
    const canForward = index < history.entries.length - 1;
    let title = tab.error || !entry ? "" : String(entry.title || "").slice(0, 200);
    if (title === "about:blank") title = "";
    if (canBack === tab.canBack && canForward === tab.canForward && title === tab.title) return;
    tab.canBack = canBack;
    tab.canForward = canForward;
    if (title !== tab.title) {
      tab.title = title;
      if (title && isHttpUrl(tab.url)) this.store.addHistory(tab.url, title);
    }
    this._changed();
  }

  async _loadFavicon(tab) {
    const page = tab.page;
    const origin = originOf(tab.url);
    if (!page || tab.error || !isHttpUrl(tab.url)) return;
    if (this.faviconCache.has(origin)) {
      if (tab.favicon !== this.faviconCache.get(origin)) {
        tab.favicon = this.faviconCache.get(origin);
        this._changed();
      }
      return;
    }
    let icon = "";
    try {
      const result = await page.evaluate(FAVICON_SCRIPT);
      if (typeof result === "string" && result.length < FAVICON_MAX_CHARS && /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(result)) {
        icon = result;
      }
    } catch {}
    if (this.faviconCache.size >= 200) this.faviconCache.delete(this.faviconCache.keys().next().value);
    this.faviconCache.set(origin, icon);
    if (tab.page === page && originOf(tab.url) === origin && tab.favicon !== icon) {
      tab.favicon = icon;
      this._changed();
    }
  }

  // ------------------------------------------------------------- display

  setLocale({ languages, timezone }) {
    const langs = typeof languages === "string" && /^[A-Za-z0-9,\- ]{2,120}$/.test(languages) ? languages : "";
    const zone = typeof timezone === "string" && /^[A-Za-z0-9_+\-/]{1,64}$/.test(timezone) ? timezone : "";
    if (langs === this.locale.languages && zone === this.locale.timezone) return;
    this.locale = { languages: langs, timezone: zone };
    for (const tab of this._liveTabs()) this._applyIdentity(tab).catch(NOOP);
  }

  async _applyIdentity(tab) {
    const cdp = tab.cdp;
    if (!cdp || !this.userAgents) return;
    const identity = tab.viewport.mobile ? this.userAgents.mobile : this.userAgents.desktop;
    const override = { ...identity };
    if (this.locale.languages) override.acceptLanguage = this.locale.languages;
    await cdp.send("Emulation.setUserAgentOverride", override);
    if (this.locale.timezone) await cdp.send("Emulation.setTimezoneOverride", { timezoneId: this.locale.timezone }).catch(NOOP);
  }

  normalizeViewport(raw) {
    const v = raw && typeof raw === "object" ? raw : {};
    const w = Math.round(clamp(v.w, 240, 3840));
    const h = Math.round(clamp(v.h, 160, 2400));
    const scale = Math.round(clamp(v.scale, 1, this.config.maxScale) * 4) / 4;
    const touch = Boolean(v.touch);
    const sharp = v.picture === "sharp";
    return {
      w,
      h,
      scale: sharp ? scale : 1,
      touch,
      mobile: touch && w < 700,
      quality: sharp ? Math.min(92, this.config.jpegQuality + 15) : this.config.jpegQuality,
    };
  }

  setViewport(tab, raw) {
    const next = this.normalizeViewport(raw);
    const prev = tab.viewport;
    if (JSON.stringify(next) === JSON.stringify(prev)) return;
    tab.viewport = next;
    if (!tab.cdp) return;
    const cdp = tab.cdp;
    this._applyViewport(tab)
      .then(() => {
        if (tab.cdp !== cdp) return;
        if (tab.casting) this._startCast(tab);
        if (next.touch) cdp.send("Runtime.evaluate", { expression: KEEP_FOCUS_VISIBLE_SCRIPT }).catch(NOOP);
        this._scheduleProbe(tab);
      })
      .catch(NOOP);
    if (next.mobile !== prev.mobile) this._applyIdentity(tab).catch(NOOP);
  }

  async _applyViewport(tab) {
    const cdp = tab.cdp;
    const v = tab.viewport;
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: v.w,
      height: v.h,
      deviceScaleFactor: v.scale,
      mobile: v.mobile,
      screenWidth: v.w,
      screenHeight: v.h,
    });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: v.touch, maxTouchPoints: v.touch ? 5 : 1 });
  }

  _startCast(tab) {
    const cdp = tab.cdp;
    if (!cdp || tab.viewers.size === 0) return;
    const v = tab.viewport;
    tab.casting = true;
    clearTimeout(tab.castRetry);
    cdp
      .send("Page.startScreencast", {
        format: "jpeg",
        quality: v.quality,
        maxWidth: Math.round(v.w * v.scale),
        maxHeight: Math.round(v.h * v.scale),
        everyNthFrame: 1,
      })
      .then(() => {
        tab.castRetries = 0;
      })
      .catch(() => {
        // Refused while a navigation is in flight: try again in a moment.
        if (tab.cdp !== cdp || !tab.casting || tab.castRetries >= CAST_RETRY_LIMIT) return;
        tab.castRetries += 1;
        tab.castRetry = setTimeout(() => this._startCast(tab), CAST_RETRY_MS);
      });
  }

  _stopCast(tab) {
    clearTimeout(tab.castRetry);
    tab.castRetries = 0;
    if (!tab.casting) return;
    tab.casting = false;
    if (tab.cdp) tab.cdp.send("Page.stopScreencast").catch(NOOP);
  }

  addViewer(tab, viewer) {
    tab.viewers.add(viewer);
    tab.lastActive = Date.now();
    if (tab.page) this._startCast(tab);
    else if (tab.url && !tab.crashed && !tab.error) this._wake(tab);
  }

  removeViewer(tab, viewer) {
    if (!tab.viewers.delete(viewer)) return;
    tab.lastActive = Date.now();
    if (tab.viewers.size > 0) return;
    this._stopCast(tab);
    if (tab.dialog && tab.cdp) {
      tab.cdp.send("Page.handleJavaScriptDialog", { accept: false }).catch(NOOP);
      tab.dialog = null;
    }
  }

  // ---------------------------------------------------------- navigation

  _searchOptions() {
    const settings = this.store.get("settings") || {};
    return { engine: settings.searchEngine || this.config.defaultSearch, safe: this.config.safeBrowsing };
  }

  async navigate(tab, input) {
    const url = resolveInput(input, this._searchOptions());
    if (!url) return;
    tab.url = url;
    tab.title = "";
    tab.favicon = this.faviconCache.get(originOf(url)) || "";
    tab.error = null;
    tab.crashed = false;
    tab.loading = true;
    tab.lastActive = Date.now();
    this._changed();
    await this._open(tab, url);
  }

  _wake(tab) {
    if (tab.page || tab.opening || !tab.url) return Promise.resolve();
    tab.loading = true;
    tab.crashed = false;
    this._changed();
    return this._open(tab, tab.url);
  }

  async _open(tab, url) {
    const seq = ++tab.navSeq;
    try {
      await this._ensurePage(tab);
      if (tab.navSeq !== seq || !tab.cdp) return;
      const cdp = tab.cdp;
      const result = await cdp.send("Page.navigate", { url });
      if (tab.navSeq !== seq || tab.cdp !== cdp || !result.errorText) return;
      if (result.errorText === "net::ERR_ABORTED") {
        // A download, or the page moved on: show where the tab really is.
        const actual = tab.page.url();
        tab.url = actual === "about:blank" ? "" : actual;
        tab.loading = false;
      } else if (!tab.error) {
        tab.error = this._describeError(result.errorText, url);
        tab.loading = false;
      }
      this._changed();
    } catch (err) {
      if (tab.navSeq !== seq || tab.closed) return;
      tab.loading = false;
      tab.error = { code: "engine", reason: "", message: this.state === "error" ? this.error : "The page could not be opened." };
      this._changed();
    }
  }

  async back(tab) {
    await this._step(tab, -1);
  }

  async forward(tab) {
    await this._step(tab, 1);
  }

  async _step(tab, delta) {
    const cdp = tab.cdp;
    if (!cdp) return;
    try {
      const history = await cdp.send("Page.getNavigationHistory");
      const entry = history.entries[history.currentIndex + delta];
      if (entry && entry.url !== "about:blank") await cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id });
    } catch {}
  }

  async reload(tab) {
    if (!tab.url) return;
    if (!tab.page || tab.error || tab.crashed) {
      await this.navigate(tab, tab.url);
      return;
    }
    tab.cdp.send("Page.reload").catch(NOOP);
  }

  stop(tab) {
    if (tab.cdp) tab.cdp.send("Page.stopLoading").catch(NOOP);
  }

  // --------------------------------------------------------------- input

  _input(tab, fn) {
    tab.queue = tab.queue
      .then(() => (tab.cdp ? fn(tab.cdp) : undefined))
      .catch(NOOP);
  }

  mouse(tab, m) {
    const type = { move: "mouseMoved", down: "mousePressed", up: "mouseReleased" }[m.k];
    if (!type) return;
    const event = {
      type,
      x: clamp(m.x, 0, tab.viewport.w),
      y: clamp(m.y, 0, tab.viewport.h),
      button: MOUSE_BUTTONS[m.b] || "none",
      buttons: clamp(m.bs, 0, 31) | 0,
      clickCount: clamp(m.c, 0, 3) | 0,
      modifiers: clamp(m.m, 0, 15) | 0,
    };
    this._input(tab, (cdp) => void cdp.send("Input.dispatchMouseEvent", event).catch(NOOP));
    if (m.k === "up") this._scheduleProbe(tab);
  }

  wheel(tab, m) {
    const event = {
      type: "mouseWheel",
      x: clamp(m.x, 0, tab.viewport.w),
      y: clamp(m.y, 0, tab.viewport.h),
      deltaX: clamp(m.dx, -6000, 6000),
      deltaY: clamp(m.dy, -6000, 6000),
      modifiers: clamp(m.m, 0, 15) | 0,
    };
    this._input(tab, (cdp) => void cdp.send("Input.dispatchMouseEvent", event).catch(NOOP));
  }

  key(tab, k, viewer) {
    const down = k.k === "down";
    if (!down && k.k !== "up") return;
    const key = String(k.key || "").slice(0, 32);
    const modifiers = clamp(k.m, 0, 15) | 0;
    let text = "";
    if (down) {
      if (key === "Enter") text = "\r";
      else if ([...key].length === 1 && !(modifiers & (MODIFIER.ctrl | MODIFIER.meta))) text = key;
    }
    const event = {
      type: down ? (text ? "keyDown" : "rawKeyDown") : "keyUp",
      key,
      code: String(k.code || "").slice(0, 32),
      windowsVirtualKeyCode: clamp(k.kc, 0, 255) | 0,
      nativeVirtualKeyCode: clamp(k.kc, 0, 255) | 0,
      modifiers,
      autoRepeat: Boolean(k.r),
      location: clamp(k.loc, 0, 3) | 0,
    };
    if (text) {
      event.text = text;
      event.unmodifiedText = text;
    }
    const copying = down && modifiers === MODIFIER.ctrl && /^[cx]$/i.test(key);
    this._input(tab, async (cdp) => {
      if (copying) {
        // Read the selection before a cut removes it, and hand it to the
        // person's own clipboard.
        try {
          const result = await cdp.send("Runtime.evaluate", { expression: SELECTION_SCRIPT, returnByValue: true });
          const selected = result && result.result && typeof result.result.value === "string" ? result.result.value : "";
          this.emit("clipboard", viewer, selected.slice(0, 200000));
        } catch {
          this.emit("clipboard", viewer, "");
        }
      }
      cdp.send("Input.dispatchKeyEvent", event).catch(NOOP);
    });
  }

  insertText(tab, text) {
    const value = String(text || "").slice(0, 20000);
    if (!value) return;
    this._input(tab, (cdp) => void cdp.send("Input.insertText", { text: value }).catch(NOOP));
  }

  touch(tab, t) {
    const type = { start: "touchStart", move: "touchMove", end: "touchEnd", cancel: "touchCancel" }[t.k];
    if (!type || !Array.isArray(t.pts)) return;
    const touchPoints = t.pts.slice(0, 5).map((p) => ({
      x: clamp(p && p.x, 0, tab.viewport.w),
      y: clamp(p && p.y, 0, tab.viewport.h),
      id: clamp(p && p.id, 0, 1000) | 0,
      radiusX: 10,
      radiusY: 10,
      force: 1,
    }));
    this._input(tab, (cdp) => void cdp.send("Input.dispatchTouchEvent", { type, touchPoints }).catch(NOOP));
    if (t.k === "end") this._scheduleProbe(tab);
  }

  replyDialog(tab, accept, text) {
    if (!tab.dialog || !tab.cdp) return;
    tab.dialog = null;
    tab.cdp.send("Page.handleJavaScriptDialog", { accept: Boolean(accept), promptText: String(text || "").slice(0, 2000) }).catch(NOOP);
    this.emit("dialog", tab);
  }

  _scheduleProbe(tab) {
    if (!tab.viewport.touch || !tab.cdp) return;
    clearTimeout(tab.probeTimer);
    tab.probeTimer = setTimeout(async () => {
      const cdp = tab.cdp;
      if (!cdp || tab.viewers.size === 0) return;
      try {
        const result = await cdp.send("Runtime.evaluate", { expression: PROBE_SCRIPT, returnByValue: true });
        const value = result && result.result && result.result.value;
        if (value && tab.cdp === cdp) this.emit("fields", tab, value);
      } catch {}
    }, PROBE_DELAY_MS);
  }
}

module.exports = { Engine, describeLaunchError, childEnv };
