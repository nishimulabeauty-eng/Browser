// Turtle Browser - the page you see. It draws the picture that the browser on
// the server sends, and sends your clicks, touches and typing back to it.
//
// It runs in two places: on Turtle Browser's own page, and inside any other
// page when started by the bookmarklet (src/embed.js wraps this file for
// that). There it lives in a closed shadow root, so the two pages' styles and
// scripts stay apart, and talks to the Turtle Browser server directly.
(() => {
  "use strict";

  // Provided by the bookmarklet wrapper; absent on Turtle Browser's own page.
  const embed = typeof TURTLE_EMBED === "undefined" ? null : TURTLE_EMBED;
  const root = embed ? embed.root : document; // where our elements live
  const base = embed ? embed.base : document.baseURI; // the Turtle Browser server
  const focused = () => root.activeElement;

  const $ = (id) => root.getElementById(id);
  const els = {
    login: $("login"), loginForm: $("login-form"), loginCode: $("login-code"), loginError: $("login-error"),
    app: $("app"), tabstrip: $("tabstrip"),
    back: $("back"), forward: $("forward"), reload: $("reload"),
    addressForm: $("address-form"), address: $("address"), badge: $("site-badge"),
    star: $("star"), keyboard: $("keyboard"), menuButton: $("menu-button"), embedClose: $("embed-close"), progress: $("progress"),
    stage: $("stage"), screen: $("screen"),
    start: $("start"), startForm: $("start-form"), startInput: $("start-input"), startBookmarks: $("start-bookmarks"), startHint: $("start-hint"),
    notice: $("notice"), noticeSpinner: $("notice-spinner"), noticeTitle: $("notice-title"), noticeText: $("notice-text"), noticeCode: $("notice-code"), noticeAction: $("notice-action"),
    pill: $("type-pill"), kbd: $("kbd"),
    menu: $("menu"), menuSignOut: $("menu-sign-out"), menuBookmarklet: $("menu-bookmarklet"), menuForward: $("menu-forward"), menuReload: $("menu-reload"), menuStar: $("menu-star"),
    panel: $("panel"), panelTitle: $("panel-title"), panelBody: $("panel-body"), panelClose: $("panel-close"),
    dialog: $("dialog"), dialogForm: $("dialog-form"), dialogOrigin: $("dialog-origin"), dialogMessage: $("dialog-message"), dialogInput: $("dialog-input"), dialogCancel: $("dialog-cancel"),
    toasts: $("toasts"),
  };
  const ctx = els.screen.getContext("2d", { alpha: false });

  const touchMode = matchMedia("(pointer: coarse)").matches;
  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
  const FRAME_HEADER_BYTES = 24;

  // On another site's page the sign-in is kept for this browser tab only,
  // because that site's own scripts can read what is stored here.
  const storeName = embed ? "sessionStorage" : "localStorage";
  const storage = {
    get(key) { try { return window[storeName].getItem(key); } catch { return null; } },
    set(key, value) { try { value === null ? window[storeName].removeItem(key) : window[storeName].setItem(key, value); } catch {} },
  };

  const state = {
    token: storage.get("turtle.token") || "",
    authRequired: false,
    ws: null,
    conn: "connecting", // connecting | open | retrying
    blocked: "", // why Turtle Browser cannot run on this page, if it cannot
    everConnected: false,
    denied: false,
    retries: 0,
    tabs: [],
    active: 0,
    engine: { state: "stopped", error: "" },
    bookmarks: [],
    settings: {},
    server: {},
    searchEngines: [],
    frameTab: 0,
    frameSeq: 0,
    scroll: { x: 0, y: 0, zoom: 1 },
    viewport: { w: 1280, h: 720, scale: 1, touch: touchMode },
    fields: { rects: [], focus: "none" },
    panel: "",
    history: null,
    dialog: null,
  };

  let retryTimer = 0;
  let hiddenTimer = 0;
  let noticeAction = null;
  const tabEls = new Map();

  // ------------------------------------------------------------ helpers

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
        else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? "" : value);
      }
    }
    for (const child of children) if (child) node.append(child);
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#i-" + name);
    svg.append(use);
    return svg;
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
  }

  function prettyUrl(url) {
    return String(url || "").replace(/^https:\/\//, "").replace(/^([^/?#]+)\/$/, "$1");
  }

  function activeTab() {
    return state.tabs.find((t) => t.id === state.active) || null;
  }

  function toast(text) {
    const node = el("div", { class: "toast", text });
    els.toasts.append(node);
    setTimeout(() => node.remove(), 4500);
  }

  function send(message) {
    if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(message));
  }

  // --------------------------------------------------------- connection

  async function boot() {
    let reachable = true;
    try {
      const status = await (await fetch(new URL("api/status", base), { cache: "no-store" })).json();
      state.authRequired = Boolean(status.authRequired);
    } catch {
      reachable = false;
      state.authRequired = false;
    }
    if (embed && !reachable) {
      block("Turtle Browser could not reach its server from this page. The page may not allow it: try the bookmarklet on another page.");
    } else if (embed && !state.authRequired) {
      block("This Turtle Browser server has no access code, so it can only be used on its own page.");
    } else if (state.authRequired && !state.token) {
      showLogin("");
    } else {
      showApp();
    }
  }

  // Inside another page: that page's rules can forbid what Turtle Browser needs.
  function block(reason) {
    state.blocked = reason;
    els.login.hidden = true;
    els.app.hidden = false;
    render();
  }

  function showLogin(message) {
    els.app.hidden = true;
    els.login.hidden = false;
    els.loginError.textContent = message || "";
    els.loginCode.value = "";
    els.loginCode.focus();
  }

  function showApp() {
    els.login.hidden = true;
    els.app.hidden = false;
    state.denied = false;
    layout();
    connect();
  }

  els.loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    els.loginError.textContent = "";
    try {
      const res = await fetch(new URL("api/login", base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: els.loginCode.value }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.loginError.textContent = body.error || "Could not sign in.";
        els.loginCode.select();
        return;
      }
      state.token = body.token;
      storage.set("turtle.token", state.token);
      showApp();
    } catch {
      els.loginError.textContent = "Could not reach the server. Try again.";
    }
  });

  function signOut() {
    state.token = "";
    storage.set("turtle.token", null);
    state.denied = true;
    if (state.ws) state.ws.close();
    showLogin("");
  }

  function connect() {
    clearTimeout(retryTimer);
    if (state.ws) return;
    if (state.blocked) return;
    const url = new URL("ws", base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.search = "";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    state.ws = ws;
    setConnection(state.everConnected ? "retrying" : "connecting");

    ws.onopen = () => {
      let last = 0;
      try { last = Number(sessionStorage.getItem("turtle.tab")) || 0; } catch {}
      let tz = "";
      try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch {}
      state.viewport = measure();
      ws.send(JSON.stringify({
        t: "hello",
        token: state.token,
        vp: state.viewport,
        last,
        langs: (navigator.languages || [navigator.language || "en-US"]).slice(0, 6).join(","),
        tz,
      }));
    };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") onMessage(JSON.parse(e.data));
      else onFrame(e.data);
    };
    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.ws = null;
      state.frameTab = 0;
      if (state.denied || document.hidden) return;
      setConnection("retrying");
      const delay = Math.min(10000, 700 * 2 ** Math.min(state.retries, 5));
      state.retries += 1;
      retryTimer = setTimeout(connect, delay);
    };
  }

  function setConnection(value) {
    state.conn = value;
    renderStage();
  }

  // Free the server's resources while this page sits in a background tab.
  const onVisibility = () => {
    clearTimeout(hiddenTimer);
    if (document.hidden) {
      hiddenTimer = setTimeout(() => {
        if (state.ws) state.ws.close();
      }, 90000);
    } else if (!state.ws && !els.app.hidden && !state.denied) {
      state.retries = 0;
      connect();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  function onMessage(m) {
    switch (m.t) {
      case "init":
        state.conn = "open";
        state.everConnected = true;
        state.retries = 0;
        state.tabs = m.tabs;
        state.engine = m.engine;
        state.bookmarks = m.bookmarks || [];
        state.settings = m.settings || {};
        state.server = m.server || {};
        state.searchEngines = m.searchEngines || [];
        setActive(m.active);
        els.menuSignOut.hidden = !state.server.authRequired;
        render();
        break;
      case "tabs":
        state.tabs = m.tabs;
        if (state.frameTab) {
          const shown = state.tabs.find((t) => t.id === state.frameTab);
          if (!shown || shown.state !== "live") state.frameTab = 0;
        }
        render();
        break;
      case "active":
        if (m.tabs) state.tabs = m.tabs;
        setActive(m.id);
        render();
        break;
      case "engine":
        state.engine = { state: m.state, error: m.error };
        renderStage();
        break;
      case "data":
        state.bookmarks = m.bookmarks || [];
        state.settings = m.settings || {};
        render();
        if (state.panel) renderPanel();
        break;
      case "history":
        state.history = m.items || [];
        if (state.panel === "history") renderPanel();
        break;
      case "dialog":
        state.dialog = m.dialog && m.id === state.active ? m.dialog : null;
        renderDialog();
        break;
      case "fields":
        if (m.id === state.active) onFields(m);
        break;
      case "clip":
        onClipboardText(m.text);
        break;
      case "toast":
        toast(m.text);
        break;
      case "denied":
        state.denied = true;
        state.token = "";
        storage.set("turtle.token", null);
        showLogin("Please enter the access code again.");
        break;
    }
  }

  function setActive(id) {
    if (state.active !== id) {
      state.fields = { rects: [], focus: "none" };
      els.pill.hidden = true;
      state.dialog = null;
      renderDialog();
      if (focused() === els.address) els.address.blur();
    }
    state.active = id;
    try { sessionStorage.setItem("turtle.tab", String(id)); } catch {}
  }

  // ------------------------------------------------------------ picture

  let decoding = false;
  let queuedFrame = null;

  function onFrame(buffer) {
    if (decoding) {
      // Still drawing the previous picture: keep only the newest one.
      queuedFrame = buffer;
      return;
    }
    drawFrame(buffer);
  }

  async function drawFrame(buffer) {
    decoding = true;
    try {
      const view = new DataView(buffer);
      const tabId = view.getUint32(4, true);
      const seq = view.getUint32(8, true);
      if (tabId === state.active) {
        const blob = new Blob([new Uint8Array(buffer, FRAME_HEADER_BYTES)], { type: "image/jpeg" });
        const image = await decode(blob);
        if (tabId === state.active) {
          if (els.screen.width !== image.width || els.screen.height !== image.height) {
            els.screen.width = image.width;
            els.screen.height = image.height;
          }
          ctx.drawImage(image, 0, 0);
          const first = state.frameTab !== tabId;
          state.frameTab = tabId;
          state.frameSeq = seq;
          state.scroll = { x: view.getInt32(12, true), y: view.getInt32(16, true), zoom: view.getInt32(20, true) / 1000 };
          if (first) renderStage();
        }
        if (image.close) image.close();
      }
    } catch {}
    send({ t: "ack" });
    decoding = false;
    if (queuedFrame) {
      const next = queuedFrame;
      queuedFrame = null;
      drawFrame(next);
    }
  }

  function decode(blob) {
    if (window.createImageBitmap) return createImageBitmap(blob);
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(blob);
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode")); };
      img.src = url;
    });
  }

  function measure() {
    const rect = els.stage.getBoundingClientRect();
    return {
      w: Math.max(240, Math.round(rect.width || window.innerWidth)),
      h: Math.max(160, Math.round(rect.height || window.innerHeight - 100)),
      scale: Math.min(3, window.devicePixelRatio || 1),
      touch: touchMode,
    };
  }

  let resizeTimer = 0;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const next = measure();
      const prev = state.viewport;
      if (next.w === prev.w && next.h === prev.h && next.scale === prev.scale) return;
      state.viewport = next;
      send({ t: "resize", vp: next });
    }, 140);
  }
  new ResizeObserver(onResize).observe(els.stage);

  // Keeps the browser above the on-screen keyboard on phones and tablets.
  function layout() {
    const vv = window.visualViewport;
    if (embed) {
      embed.place();
    } else if (vv) {
      document.documentElement.style.setProperty("--vv-height", vv.height + "px");
      document.documentElement.style.setProperty("--vv-top", vv.offsetTop + "px");
    }
  }
  if (window.visualViewport) {
    visualViewport.addEventListener("resize", layout);
    visualViewport.addEventListener("scroll", layout);
  }

  // ------------------------------------------------------------- render

  function render() {
    renderTabs();
    renderToolbar();
    renderStage();
    renderStart();
  }

  function tabLabel(tab) {
    if (tab.state === "empty") return "New tab";
    return tab.title || hostOf(tab.url) || prettyUrl(tab.url) || "New tab";
  }

  function makeTab(id) {
    const node = el("div", { class: "tab", role: "tab", tabindex: "0" },
      el("span", { class: "tab-icon" }),
      el("span", { class: "tab-title" }),
      el("button", { class: "tab-close", type: "button", "aria-label": "Close tab", title: "Close tab" }, icon("close")));
    node.addEventListener("click", (e) => {
      if (e.target.closest(".tab-close")) send({ t: "tab.close", id });
      else if (id !== state.active) send({ t: "tab.activate", id });
    });
    node.addEventListener("auxclick", (e) => {
      if (e.button === 1) send({ t: "tab.close", id });
    });
    node.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        send({ t: "tab.activate", id });
      }
    });
    return node;
  }

  function updateTab(node, tab) {
    const selected = tab.id === state.active;
    node.setAttribute("aria-selected", String(selected));
    const label = tabLabel(tab);
    node.title = label;
    const title = node.querySelector(".tab-title");
    if (title.textContent !== label) title.textContent = label;

    const kind = tab.loading ? "spinner" : tab.favicon ? "image" : tab.state === "empty" ? "turtle" : "globe";
    const key = kind === "image" ? tab.favicon : kind;
    if (node._iconKey !== key) {
      node._iconKey = key;
      let next;
      if (kind === "spinner") next = el("span", { class: "tab-spinner" });
      else if (kind === "image") next = el("img", { class: "tab-icon", alt: "", src: tab.favicon });
      else next = icon(kind);
      if (kind !== "spinner") next.classList.add("tab-icon");
      node.firstChild.replaceWith(next);
    }
  }

  const newTabButton = el("button", { id: "new-tab", type: "button", title: "New tab", "aria-label": "New tab", onclick: () => send({ t: "tab.new" }) }, icon("plus"));

  function renderTabs() {
    const strip = els.tabstrip;
    if (newTabButton.parentNode !== strip) strip.append(newTabButton);
    const seen = new Set();
    let anchor = strip.firstChild;
    for (const tab of state.tabs) {
      seen.add(tab.id);
      let node = tabEls.get(tab.id);
      if (!node) {
        node = makeTab(tab.id);
        tabEls.set(tab.id, node);
      }
      updateTab(node, tab);
      if (node === anchor) anchor = anchor.nextSibling;
      else strip.insertBefore(node, anchor);
    }
    for (const [id, node] of tabEls) {
      if (!seen.has(id)) {
        node.remove();
        tabEls.delete(id);
      }
    }
    const current = tabEls.get(state.active);
    if (current && renderTabs.lastActive !== state.active) {
      renderTabs.lastActive = state.active;
      current.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function isBookmarked(url) {
    return state.bookmarks.some((b) => b.url === url);
  }

  function renderToolbar() {
    const tab = activeTab();
    const hasPage = Boolean(tab && tab.url);
    els.back.disabled = !(tab && tab.canBack);
    els.forward.disabled = !(tab && tab.canForward);
    els.reload.disabled = !hasPage;
    const loading = Boolean(tab && tab.loading);
    if (els.reload._loading !== loading) {
      els.reload._loading = loading;
      els.reload.replaceChildren(icon(loading ? "close" : "reload"));
      els.reload.title = loading ? "Stop" : "Reload";
      els.reload.setAttribute("aria-label", els.reload.title);
    }
    els.progress.classList.toggle("on", loading);

    const url = tab ? tab.url : "";
    if (focused() !== els.address) els.address.value = prettyUrl(url);
    const badge = !url ? "search" : url.startsWith("https://") ? "lock" : "warn";
    els.badge.firstElementChild.setAttribute("href", "#i-" + badge);
    els.badge.classList.toggle("insecure", badge === "warn");

    const canStar = /^https?:\/\//.test(url);
    els.star.disabled = !canStar;
    const starred = canStar && isBookmarked(url);
    els.star.setAttribute("aria-pressed", String(starred));
    els.star.title = starred ? "Remove bookmark" : "Bookmark this page";
    els.star.setAttribute("aria-label", els.star.title);
    els.keyboard.hidden = !touchMode;
    els.menuForward.disabled = els.forward.disabled;
    els.menuReload.disabled = els.reload.disabled;
    els.menuStar.disabled = !canStar;
    els.menuStar.textContent = starred ? "Remove bookmark" : "Bookmark this page";
    if (!embed) document.title = tab && tab.state !== "empty" ? tabLabel(tab) + " - Turtle Browser" : "Turtle Browser";
  }

  const ERROR_TEXT = {
    "safe-browsing": ["Blocked by the family filter", (h) => `${h} is on a list of sites with malware or adult content, so Turtle Browser did not open it.`],
    "private-network": ["That address is private", (h) => `${h} is on a private network. A browser running on a server is not allowed to open those.`],
    ads: ["Blocked ad or tracker", (h) => `${h} is on the ad and tracker block list.`],
    dns: ["Can't find that site", (h) => `There doesn't seem to be a site at ${h}. Check the spelling.`],
  };

  function errorNotice(tab) {
    const error = tab.error;
    const host = hostOf(tab.url) || "this address";
    const retry = ["Try again", () => send({ t: "reload" })];
    if (error.code === "engine") {
      return { title: "The browser engine isn't running", text: error.message || state.engine.error || "", action: ["Try again", () => send({ t: "engine.retry" })] };
    }
    if (ERROR_TEXT[error.reason]) {
      const [title, text] = ERROR_TEXT[error.reason];
      return { title, text: text(host), code: error.code, action: error.reason === "dns" ? retry : null };
    }
    const code = error.code || "";
    if (/NAME_NOT_RESOLVED/.test(code)) return { title: ERROR_TEXT.dns[0], text: ERROR_TEXT.dns[1](host), code, action: retry };
    if (/CERT|SSL/.test(code)) return { title: "This connection isn't secure", text: `${host} did not prove who it is, so the page was not opened.`, code, action: retry };
    if (/TIMED_OUT|REFUSED|RESET|TUNNEL|UNREACHABLE|CLOSED|EMPTY_RESPONSE/.test(code)) {
      return { title: "This site can't be reached", text: `${host} did not answer. It may be down, or it may not accept visits from servers.`, code, action: retry };
    }
    return { title: "This page didn't load", text: `Something went wrong opening ${host}.`, code, action: retry };
  }

  function currentNotice(tab) {
    if (state.blocked) return { title: "Turtle Browser can't run on this page", text: state.blocked };
    if (state.conn !== "open") {
      let text = state.retries > 2 ? "The server may be waking up. On free hosting this can take about a minute." : "";
      if (embed && state.retries > 2 && !state.everConnected) text += " If it never connects, this page may not allow it: try the bookmarklet on another page.";
      return { spin: true, title: state.conn === "retrying" ? "Reconnecting…" : "Connecting…", text };
    }
    if (!tab) return { spin: true, title: "Loading…" };
    if (tab.state === "empty") return null;
    if (tab.error) return errorNotice(tab);
    if (tab.state === "crashed") {
      return { title: "This page crashed", text: "It probably needed more memory than the server has.", action: ["Reload", () => send({ t: "reload" })] };
    }
    if (state.engine.state === "error") {
      return { title: "The browser engine isn't running", text: state.engine.error, action: ["Try again", () => send({ t: "engine.retry" })] };
    }
    if (state.frameTab !== tab.id) {
      const title = state.engine.state === "starting" ? "Starting the browser…" : tab.state === "asleep" ? "Waking this tab…" : "Loading…";
      return { spin: true, title, text: hostOf(tab.url) };
    }
    return null;
  }

  function renderStage() {
    const tab = activeTab();
    const notice = currentNotice(tab);
    const showStart = !notice && Boolean(tab) && tab.state === "empty";
    els.start.hidden = !showStart;
    els.notice.hidden = !notice;
    if (showStart && renderStage.lastStart !== tab.id) {
      renderStage.lastStart = tab.id;
      els.startInput.value = "";
      // Put the cursor in the search box, unless the person is already typing somewhere.
      const elsewhere = focused() && focused() !== document.body && focused() !== els.kbd;
      if (!touchMode && !state.panel && els.dialog.hidden && !elsewhere) els.startInput.focus();
    }
    if (!showStart) renderStage.lastStart = 0;
    if (!notice) return;
    els.noticeSpinner.hidden = !notice.spin;
    els.noticeTitle.textContent = notice.title;
    els.noticeText.textContent = notice.text || "";
    els.noticeCode.textContent = notice.code || "";
    noticeAction = notice.action ? notice.action[1] : null;
    els.noticeAction.hidden = !notice.action;
    if (notice.action) els.noticeAction.textContent = notice.action[0];
  }

  els.noticeAction.addEventListener("click", () => noticeAction && noticeAction());

  function renderStart() {
    const tiles = state.bookmarks.slice(0, 12).map((b) =>
      el("button", { class: "tile", type: "button", title: b.url, onclick: () => navigate(b.url) },
        el("span", { class: "avatar", text: (hostOf(b.url) || "?")[0] }),
        el("span", { class: "label", text: b.title || hostOf(b.url) })));
    els.startBookmarks.replaceChildren(...tiles);
    const name = (state.searchEngines.find((e) => e.id === (state.settings.searchEngine || state.server.defaultSearch)) || {}).name;
    els.startHint.textContent = tiles.length
      ? ""
      : `Pages open on your Turtle server and are shown here.${name ? " Searching with " + name + "." : ""} Star a page to pin it to this screen.`;
  }

  // --------------------------------------------------------- navigation

  function navigate(input) {
    const text = String(input || "").trim();
    if (!text) return;
    send({ t: "nav", input: text });
    els.address.blur();
    els.startInput.blur();
    if (!touchMode) focusPage();
  }

  els.addressForm.addEventListener("submit", (e) => {
    e.preventDefault();
    navigate(els.address.value);
  });
  els.startForm.addEventListener("submit", (e) => {
    e.preventDefault();
    navigate(els.startInput.value);
  });
  // Focusing the address bar shows the full address, selected, so typing
  // replaces it. The click that gave it focus must not undo that selection.
  let keepSelection = false;
  els.address.addEventListener("focus", () => {
    const tab = activeTab();
    els.address.value = tab ? tab.url : "";
    els.address.select();
    keepSelection = true;
  });
  els.address.addEventListener("mouseup", (e) => {
    if (!keepSelection) return;
    keepSelection = false;
    e.preventDefault();
  });
  els.address.addEventListener("input", () => (keepSelection = false));
  els.address.addEventListener("blur", () => {
    keepSelection = false;
    renderToolbar();
  });
  els.address.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      els.address.blur();
      focusPage();
    }
  });

  els.back.addEventListener("click", () => send({ t: "back" }));
  els.forward.addEventListener("click", () => send({ t: "forward" }));
  els.reload.addEventListener("click", () => send({ t: els.reload._loading ? "stop" : "reload" }));

  els.star.addEventListener("click", toggleBookmark);

  function toggleBookmark() {
    const tab = activeTab();
    if (!tab || !/^https?:\/\//.test(tab.url)) return;
    const next = isBookmarked(tab.url)
      ? state.bookmarks.filter((b) => b.url !== tab.url)
      : [...state.bookmarks, { title: tab.title || hostOf(tab.url), url: tab.url }];
    state.bookmarks = next;
    send({ t: "bookmarks.set", bookmarks: next });
    renderToolbar();
  }

  // ------------------------------------------------------- menu & panel

  function closeMenu() {
    els.menu.hidden = true;
    els.menuButton.setAttribute("aria-expanded", "false");
  }

  els.menuButton.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = els.menu.hidden;
    if (open) {
      const rect = els.menuButton.getBoundingClientRect();
      els.menu.style.top = Math.round(rect.bottom + 6) + "px";
    }
    els.menu.hidden = !open;
    els.menuButton.setAttribute("aria-expanded", String(open));
  });
  root.addEventListener("pointerdown", (e) => {
    if (!els.menu.hidden && !els.menu.contains(e.target) && !els.menuButton.contains(e.target)) closeMenu();
  });
  els.menu.addEventListener("click", (e) => {
    const action = e.target.closest("button") && e.target.closest("button").dataset.action;
    if (!action) return;
    closeMenu();
    if (action === "new-tab") send({ t: "tab.new" });
    else if (action === "sign-out") signOut();
    else if (action === "forward") send({ t: "forward" });
    else if (action === "reload") send({ t: "reload" });
    else if (action === "star") toggleBookmark();
    else openPanel(action);
  });

  function openPanel(name) {
    state.panel = name;
    if (name === "history") {
      state.history = null;
      send({ t: "history.get" });
    }
    els.panel.hidden = false;
    renderPanel();
  }

  function closePanel() {
    state.panel = "";
    els.panel.hidden = true;
  }
  els.panelClose.addEventListener("click", closePanel);

  function linkItem(entry, onRemove) {
    return el("div", { class: "item" },
      el("button", { class: "open", type: "button", onclick: () => { closePanel(); navigate(entry.url); } },
        el("span", { class: "name", text: entry.title || hostOf(entry.url) || entry.url }),
        el("span", { class: "url", text: prettyUrl(entry.url) })),
      onRemove && el("button", { class: "remove", type: "button", title: "Remove", "aria-label": "Remove", onclick: onRemove }, icon("trash")));
  }

  function renderPanel() {
    const body = els.panelBody;
    if (state.panel === "bookmarks") {
      els.panelTitle.textContent = "Bookmarks";
      if (!state.bookmarks.length) {
        body.replaceChildren(el("p", { class: "empty", text: "No bookmarks yet. Tap the star in the toolbar to save a page." }));
        return;
      }
      body.replaceChildren(...state.bookmarks.map((b) =>
        linkItem(b, () => {
          state.bookmarks = state.bookmarks.filter((x) => x.url !== b.url);
          send({ t: "bookmarks.set", bookmarks: state.bookmarks });
          renderPanel();
          render();
        })));
    } else if (state.panel === "history") {
      els.panelTitle.textContent = "History";
      if (!state.history) {
        body.replaceChildren(el("p", { class: "empty", text: "Loading…" }));
      } else if (!state.history.length) {
        body.replaceChildren(el("p", { class: "empty", text: "Pages you visit will show up here." }));
      } else {
        body.replaceChildren(
          el("div", { class: "panel-actions" },
            el("button", { class: "plain", type: "button", text: "Clear history", onclick: () => send({ t: "history.clear" }) })),
          ...state.history.map((h) => linkItem(h, null)));
      }
    } else if (state.panel === "settings") {
      els.panelTitle.textContent = "Settings";
      renderSettings(body);
    } else if (state.panel === "bookmarklet") {
      els.panelTitle.textContent = "Bookmarklet";
      renderBookmarklet(body);
    }
  }

  // The address to save as a bookmark. Tapping that bookmark on another
  // website adds Turtle Browser to that page.
  function bookmarkletCode() {
    const script = new URL("bookmarklet.js", base).href;
    return "javascript:(()=>{const s=document.createElement('script');s.src='" + script + "';" +
      "s.onerror=()=>alert('Turtle Browser cannot be added to this page. Try it on another website.');" +
      "document.documentElement.appendChild(s)})()";
  }

  function renderBookmarklet(body) {
    const code = bookmarkletCode();
    const box = el("textarea", { class: "code-box", readonly: true, rows: "7", "aria-label": "Bookmarklet code" });
    box.value = code;
    const copied = el("span", { class: "hint", role: "status" });
    const copy = el("button", { class: "primary", type: "button", text: "Copy code", onclick: async () => {
      let ok = false;
      try {
        await navigator.clipboard.writeText(code);
        ok = true;
      } catch {
        box.focus();
        box.select();
        try { ok = document.execCommand("copy"); } catch {}
      }
      copied.textContent = ok ? "Copied." : "Press and hold the code above to copy it.";
    } });
    const step = (text) => el("li", { text });
    body.replaceChildren(
      el("div", { class: "setting" },
        el("p", { class: "hint", text: "A bookmarklet is a bookmark that opens Turtle Browser on top of whatever website you are on." })),
      el("div", { class: "setting" }, box, el("div", { class: "copy-row" }, copy, copied)),
      el("div", { class: "setting" },
        el("label", { text: touchMode ? "On an iPad or iPhone" : "Setting it up" }),
        el("ol", { class: "steps" },
          step("Tap Copy code."),
          step(touchMode ? "Tap Share, then Add Bookmark, and save it. Any name will do." : "Bookmark this page. Any name will do."),
          step(touchMode ? "Open Bookmarks, tap Edit, then tap the new bookmark." : "Edit the new bookmark."),
          step("Delete its address, paste the code in its place, and save."),
          step("Test it: with this page still open, tap the bookmark. A message should say that it works."),
          step("Now open any other website and tap the bookmark there."))),
      el("div", { class: "facts" },
        el("div", null, el("b", { text: "Nothing happens? " }), "Bookmarklets do not run on Safari's blank start page: open a website first. If the test in step 5 shows no message, the address was not saved exactly: repeat steps 3 and 4."),
        el("div", null, el("b", { text: "Some sites block it. " }), "You will get a message saying so. Try another website, or use this page directly.")));
  }

  function renderSettings(body) {
    const server = state.server;
    const search = el("select", { id: "set-search" },
      ...state.searchEngines.map((e) => el("option", { value: e.id, text: e.name })));
    search.value = state.settings.searchEngine || server.defaultSearch || "duckduckgo";
    search.addEventListener("change", () => send({ t: "settings.set", settings: { searchEngine: search.value } }));

    const picture = el("select", { id: "set-picture" },
      el("option", { value: "fast", text: "Faster" }),
      el("option", { value: "sharp", text: "Sharper" }));
    picture.value = state.settings.picture || (server.lowPower ? "fast" : "sharp");
    picture.addEventListener("change", () => send({ t: "settings.set", settings: { picture: picture.value } }));

    const fact = (label, value) => el("div", null, el("b", { text: label + ": " }), value);
    body.replaceChildren(
      el("div", { class: "setting" },
        el("label", { for: "set-search", text: "Search engine" }), search,
        el("p", { class: "hint", text: "Used when you type words instead of a web address." })),
      el("div", { class: "setting" },
        el("label", { for: "set-picture", text: "Picture" }), picture,
        el("p", { class: "hint", text: "Sharper looks better but needs a faster server and connection." })),
      el("div", { class: "facts" },
        fact("Server", server.lowPower ? "small (low-power mode)" : "standard"),
        fact("Family filter", server.safeBrowsing ? "on - blocks known malware and adult sites" : "off"),
        fact("Ad blocking", server.blockAds ? "on" : "off"),
        fact("Bookmarks and history", server.storage === "firebase" ? "saved in Firebase" : "saved on the server's disk"),
        fact("Version", server.version || "")),
      el("div", { class: "setting" },
        el("p", { class: "hint", text: "Tip: on an iPad or phone, use Share → Add to Home Screen to open Turtle Browser full screen like an app." })));
  }

  // -------------------------------------------------------- page dialogs

  function renderDialog() {
    const d = state.dialog;
    els.dialog.hidden = !d;
    if (!d) return;
    const tab = activeTab();
    els.dialogOrigin.textContent = (tab && hostOf(tab.url) ? hostOf(tab.url) : "This page") + " says";
    els.dialogMessage.textContent = d.message;
    els.dialogInput.hidden = d.kind !== "prompt";
    els.dialogInput.value = d.value || "";
    els.dialogCancel.hidden = d.kind === "alert";
    (d.kind === "prompt" ? els.dialogInput : els.dialogForm.querySelector(".primary")).focus();
  }

  function answerDialog(accept) {
    if (!state.dialog) return;
    send({ t: "dialog", accept, text: els.dialogInput.value });
    state.dialog = null;
    renderDialog();
    focusPage();
  }
  els.dialogForm.addEventListener("submit", (e) => {
    e.preventDefault();
    answerDialog(true);
  });
  els.dialogCancel.addEventListener("click", () => answerDialog(false));

  // ------------------------------------------------- mouse (and trackpad)

  function point(clientX, clientY) {
    const rect = els.screen.getBoundingClientRect();
    return {
      x: Math.round(((clientX - rect.left) * state.viewport.w) / rect.width),
      y: Math.round(((clientY - rect.top) * state.viewport.h) / rect.height),
    };
  }

  function modifiers(e) {
    let m = 0;
    if (e.altKey) m |= MOD.alt;
    if (e.shiftKey) m |= MOD.shift;
    // The browser on the server is not a Mac, so Command acts as Control.
    if (e.ctrlKey || (isMac && e.metaKey)) m |= MOD.ctrl;
    if (!isMac && e.metaKey) m |= MOD.meta;
    return m;
  }

  function focusPage() {
    if (focused() !== els.kbd) els.kbd.focus({ preventScroll: true });
  }

  const clicks = { time: 0, x: 0, y: 0, button: -1, count: 0 };
  let pendingMove = null;

  function heldButton(buttons) {
    return buttons & 1 ? 0 : buttons & 2 ? 2 : buttons & 4 ? 1 : -1;
  }

  els.screen.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch") return;
    e.preventDefault();
    closeMenu();
    focusPage();
    try { els.screen.setPointerCapture(e.pointerId); } catch {}
    const now = performance.now();
    const same = e.button === clicks.button && now - clicks.time < 450 && Math.abs(e.clientX - clicks.x) < 6 && Math.abs(e.clientY - clicks.y) < 6;
    clicks.count = same ? Math.min(3, clicks.count + 1) : 1;
    Object.assign(clicks, { time: now, x: e.clientX, y: e.clientY, button: e.button });
    send({ t: "mouse", k: "down", ...point(e.clientX, e.clientY), b: e.button, bs: e.buttons, c: clicks.count, m: modifiers(e) });
  });

  els.screen.addEventListener("pointerup", (e) => {
    if (e.pointerType === "touch") return;
    e.preventDefault();
    flushMove();
    send({ t: "mouse", k: "up", ...point(e.clientX, e.clientY), b: e.button, bs: e.buttons, c: clicks.count, m: modifiers(e) });
  });

  function flushMove() {
    if (!pendingMove) return;
    const e = pendingMove;
    pendingMove = null;
    send({ t: "mouse", k: "move", ...point(e.clientX, e.clientY), b: heldButton(e.buttons), bs: e.buttons, c: 0, m: modifiers(e) });
  }

  els.screen.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    if (!pendingMove) requestAnimationFrame(flushMove);
    pendingMove = e;
  });

  els.screen.addEventListener("contextmenu", (e) => e.preventDefault());

  let wheel = null;
  els.screen.addEventListener("wheel", (e) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? state.viewport.h : 1;
    if (!wheel) {
      wheel = { dx: 0, dy: 0 };
      requestAnimationFrame(() => {
        const w = wheel;
        wheel = null;
        send({ t: "wheel", x: w.x, y: w.y, dx: Math.round(w.dx), dy: Math.round(w.dy), m: w.m });
      });
    }
    Object.assign(wheel, point(e.clientX, e.clientY), { m: modifiers(e) });
    wheel.dx += e.deltaX * unit;
    wheel.dy += e.deltaY * unit;
  }, { passive: false });

  // --------------------------------------------------------------- touch

  const touchIds = new Map();
  let tap = null;
  let pendingTouch = false;
  let lastTouches = [];

  function touchPoints(touches) {
    const live = new Set();
    const pts = [];
    for (const t of touches) {
      live.add(t.identifier);
      if (!touchIds.has(t.identifier)) {
        let slot = 0;
        const used = new Set(touchIds.values());
        while (used.has(slot)) slot += 1;
        touchIds.set(t.identifier, slot);
      }
      pts.push({ id: touchIds.get(t.identifier), ...point(t.clientX, t.clientY) });
    }
    for (const id of [...touchIds.keys()]) if (!live.has(id)) touchIds.delete(id);
    return pts;
  }

  function onTouch(e) {
    e.preventDefault();
    closeMenu();
    const pts = touchPoints(e.touches);
    if (e.type === "touchstart") {
      const t = e.changedTouches[0];
      tap = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, at: performance.now() } : null;
      send({ t: "touch", k: "start", pts });
    } else if (e.type === "touchmove") {
      const t = e.touches[0];
      if (tap && (Math.abs(t.clientX - tap.x) > 10 || Math.abs(t.clientY - tap.y) > 10)) tap = null;
      lastTouches = pts;
      if (!pendingTouch) {
        pendingTouch = true;
        requestAnimationFrame(() => {
          pendingTouch = false;
          if (lastTouches.length) send({ t: "touch", k: "move", pts: lastTouches });
        });
      }
    } else {
      lastTouches = [];
      // A finger lifted while others stay down is reported as the rest moving.
      if (pts.length) send({ t: "touch", k: "move", pts });
      else send({ t: "touch", k: e.type === "touchcancel" ? "cancel" : "end", pts: [] });
      if (!pts.length && tap && e.type === "touchend" && performance.now() - tap.at < 600) onTap(tap);
      if (!pts.length) tap = null;
    }
  }
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
    els.screen.addEventListener(type, onTouch, { passive: false });
  }

  // The on-screen keyboard only opens from inside a touch handler, so the
  // server tells us where the text boxes are and a tap on one opens it.
  function onTap(at) {
    if (Math.abs(state.scroll.zoom - 1) > 0.01) return; // zoomed in: the "Tap to type" button takes over
    const p = point(at.x, at.y);
    const px = p.x + state.scroll.x;
    const py = p.y + state.scroll.y;
    const hit = state.fields.rects.some(([x, y, w, h]) => px >= x - 6 && px <= x + w + 6 && py >= y - 6 && py <= y + h + 6);
    if (hit) openKeyboard();
  }

  function openKeyboard() {
    resetSink();
    els.kbd.focus({ preventScroll: true });
    els.pill.hidden = true;
  }

  function onFields(m) {
    state.fields = { rects: Array.isArray(m.rects) ? m.rects : [], focus: m.focus };
    if (!touchMode) return;
    const typing = focused() === els.kbd;
    if (m.focus === "none") {
      els.pill.hidden = true;
      if (typing) els.kbd.blur();
    } else {
      els.pill.hidden = typing;
    }
  }

  els.pill.addEventListener("click", openKeyboard);
  els.keyboard.addEventListener("click", () => {
    if (focused() === els.kbd) els.kbd.blur();
    else openKeyboard();
  });
  els.kbd.addEventListener("focus", () => (els.pill.hidden = true));

  // ------------------------------------------------------------ keyboard

  function typingElsewhere(target) {
    if (!target || target === els.kbd || target === document.body) return false;
    return Boolean(target.closest && target.closest("input, textarea, select, [contenteditable], #panel, #dialog, #login, #menu"));
  }

  function pageIsShown() {
    const tab = activeTab();
    return !els.app.hidden && els.dialog.hidden && Boolean(tab) && tab.state === "live" && !tab.error;
  }

  function sendKey(kind, e, m) {
    let key = e.key;
    let code = e.code;
    let kc = e.keyCode;
    if (isMac && key === "Meta") {
      key = "Control";
      code = code === "MetaRight" ? "ControlRight" : "ControlLeft";
      kc = 17;
    }
    send({ t: "key", k: kind, key, code, kc, m, r: e.repeat, loc: e.location });
  }

  function tapKey(key, kc) {
    send({ t: "key", k: "down", key, code: key, kc, m: 0 });
    send({ t: "key", k: "up", key, code: key, kc, m: 0 });
  }

  root.addEventListener("keydown", (e) => {
    if (typingElsewhere(e.target) || !pageIsShown()) return;
    if (e.isComposing || e.keyCode === 229 || e.key === "Dead" || e.key === "Process" || e.key === "Unidentified") return;
    if (e.key === "F11" || e.key === "F12") return;
    const m = modifiers(e);
    const accel = Boolean(m & MOD.ctrl) && !e.altKey;
    const letter = e.key.length === 1 ? e.key.toLowerCase() : "";
    if (accel && letter === "v") {
      focusPage(); // the paste event that follows carries the text
      return;
    }
    if (accel && letter === "l") {
      e.preventDefault();
      els.address.focus();
      return;
    }
    if (accel && (letter === "c" || letter === "x")) expectClipboardText();
    // Text from on-screen keyboards arrives through input events instead.
    if (touchMode && [...e.key].length === 1 && !accel) return;
    e.preventDefault();
    sendKey("down", e, m);
  });

  root.addEventListener("keyup", (e) => {
    if (typingElsewhere(e.target) || !pageIsShown()) return;
    if (e.keyCode === 229 || e.key === "Dead" || e.key === "Process" || e.key === "Unidentified") return;
    if (touchMode && [...e.key].length === 1) return;
    sendKey("up", e, modifiers(e));
  });

  root.addEventListener("paste", (e) => {
    if (typingElsewhere(e.target) || !pageIsShown()) return;
    const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    e.preventDefault();
    if (text) send({ t: "text", text });
  });

  // Copy and cut: the server sends back the selected text and it is placed
  // on this device's clipboard.
  let clipboardWaiter = null;

  function expectClipboardText() {
    if (!navigator.clipboard) return;
    let resolve;
    let reject;
    const text = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    text.catch(() => {});
    clipboardWaiter = { resolve, reject };
    setTimeout(() => reject(new Error("timeout")), 2500);
    if (window.ClipboardItem && navigator.clipboard.write) {
      try {
        const item = new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) });
        navigator.clipboard.write([item]).catch(() => {});
        return;
      } catch {}
    }
    text.then((t) => navigator.clipboard.writeText(t)).catch(() => {});
  }

  function onClipboardText(text) {
    const waiter = clipboardWaiter;
    clipboardWaiter = null;
    if (!waiter) return;
    if (text) waiter.resolve(text);
    else waiter.reject(new Error("nothing selected"));
  }

  // On-screen keyboards and input methods type into the hidden text box.
  // A filler character stays in it so that Backspace always has something
  // to delete and is therefore reported.
  const FILLER = "​​";
  let composed = "";

  function resetSink() {
    els.kbd.value = FILLER;
    try { els.kbd.setSelectionRange(FILLER.length, FILLER.length); } catch {}
  }

  function replaceComposed(next) {
    let same = 0;
    while (same < composed.length && same < next.length && composed[same] === next[same]) same += 1;
    for (let i = [...composed.slice(same)].length; i > 0; i--) tapKey("Backspace", 8);
    if (next.length > same) send({ t: "text", text: next.slice(same) });
    composed = next;
  }

  els.kbd.addEventListener("compositionstart", () => (composed = ""));
  els.kbd.addEventListener("compositionupdate", (e) => replaceComposed(e.data || ""));
  els.kbd.addEventListener("compositionend", (e) => {
    replaceComposed(e.data || "");
    composed = "";
    setTimeout(resetSink, 0);
  });

  els.kbd.addEventListener("beforeinput", (e) => {
    if (e.isComposing || e.inputType === "insertCompositionText") return;
    switch (e.inputType) {
      case "insertText":
      case "insertReplacementText":
        if (e.data === "\n") tapKey("Enter", 13);
        else if (e.data) send({ t: "text", text: e.data });
        break;
      case "insertLineBreak":
      case "insertParagraph":
        tapKey("Enter", 13);
        break;
      case "deleteContentBackward":
      case "deleteWordBackward":
      case "deleteSoftLineBackward":
        tapKey("Backspace", 8);
        break;
      case "deleteContentForward":
        tapKey("Delete", 46);
        break;
      default:
        return; // paste is handled by the paste event
    }
    e.preventDefault();
  });
  els.kbd.addEventListener("input", (e) => {
    if (!e.isComposing) resetSink();
  });
  resetSink();

  // ------------------------------------------- inside another page only

  if (embed) {
    els.menuBookmarklet.hidden = true;
    els.embedClose.hidden = false;
    els.embedClose.addEventListener("click", () => embed.close());

    // What happens in the panel stays in the panel: the page underneath does
    // not get to react to (or casually watch) clicks, touches and typing here.
    const PRIVATE_EVENTS = [
      "keydown", "keyup", "keypress", "beforeinput", "input", "paste", "copy", "cut",
      "compositionstart", "compositionupdate", "compositionend",
      "pointerdown", "pointerup", "pointermove", "pointercancel", "mousedown", "mouseup", "mousemove",
      "click", "dblclick", "auxclick", "contextmenu", "wheel",
      "touchstart", "touchmove", "touchend", "touchcancel", "focusin", "focusout",
    ];
    for (const type of PRIVATE_EVENTS) root.addEventListener(type, (e) => e.stopPropagation());
    // A click on the page outside the panel closes the menu.
    const outside = () => closeMenu();
    document.addEventListener("pointerdown", outside);

    // The page's own security rules can forbid the connection to the server.
    const onViolation = (e) => {
      const target = String(e.blockedURI || "");
      if (!target || !target.includes(new URL(base).host) || state.everConnected) return;
      block("This page does not allow connections to the Turtle Browser server. Try the bookmarklet on another page.");
    };
    document.addEventListener("securitypolicyviolation", onViolation);

    embed.onClose(() => {
      state.denied = true; // stops reconnecting
      clearTimeout(retryTimer);
      clearTimeout(hiddenTimer);
      if (state.ws) state.ws.close();
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("securitypolicyviolation", onViolation);
      window.removeEventListener("resize", layout);
      if (window.visualViewport) {
        visualViewport.removeEventListener("resize", layout);
        visualViewport.removeEventListener("scroll", layout);
      }
    });
  }

  // ---------------------------------------------------------------- go

  window.addEventListener("resize", layout);
  layout();
  boot();
})();
