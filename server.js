"use strict";
// Turtle Browser: a real browser that runs on this server and is shown in
// any web page that connects to it. See README.md.

const http = require("http");
const path = require("path");
const express = require("express");
const { WebSocketServer } = require("ws");

const configModule = require("./src/config");
const { Auth, randomCode, EMBED_TOKEN_TTL_MS } = require("./src/auth");
const { buildBookmarklet } = require("./src/embed");
const { Guard } = require("./src/netguard");
const { EgressProxy } = require("./src/egress-proxy");
const { Store } = require("./src/store");
const { Engine } = require("./src/engine");
const { SEARCH_ENGINES } = require("./src/urls");

const NOOP = () => {};
const FRAME_HEADER_BYTES = 24;
const FRAME_ACK_TIMEOUT_MS = 1500;
const MAX_BUFFERED_BYTES = 3 * 1024 * 1024;
const HEARTBEAT_MS = 30000;
const HELLO_TIMEOUT_MS = 10000;

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

/** True unless the request was made by a page from some other site. */
function isSameOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// The bookmarklet setup page is where a new bookmark gets tested. Browsers
// such as Safari apply a page's content security policy to bookmarklets, so
// this one page is served without one. It is a static page: it holds no app
// code and shows nothing that came from anyone else.
const SETUP_PAGES = new Set(["/bookmarklet", "/bookmarklet.html"]);

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

async function start(env = process.env, log = console) {
  const config = configModule.load(env);

  // Never serve an unprotected browser to the internet: if it is reachable
  // from other machines and no code was chosen, make one up for this run.
  let generatedCode = "";
  if (!config.accessCode && !isLoopbackHost(config.host)) {
    generatedCode = randomCode();
    config.accessCode = generatedCode;
  }

  const auth = new Auth({ accessCode: config.accessCode, log });
  const guard = new Guard({
    safeBrowsing: config.safeBrowsing,
    blockAds: config.blockAds,
    allowPrivateNetwork: config.allowPrivateNetwork,
    log,
  });
  const proxy = new EgressProxy({ guard, log });
  const store = Store.create(config, log);
  await store.load();
  const engine = new Engine({ config, guard, proxy, store, log });
  engine.restoreTabs();

  // ------------------------------------------------------------- HTTP

  const app = express();
  app.disable("x-powered-by");
  // Cloud hosts put a proxy in front of the app; only then is the
  // X-Forwarded-For header trustworthy for telling visitors apart.
  if (config.trustProxy) app.set("trust proxy", 1);
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!SETUP_PAGES.has(req.path)) res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    next();
  });

  const api = express.Router();
  api.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // The bookmarklet runs inside other sites' pages and calls these from there.
  // No cookies are involved: signing in still takes the access code.
  api.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Max-Age", "600");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });
  api.use(express.json({ limit: "10kb" }));

  api.get("/health", (_req, res) => {
    res.json({ ok: true, service: "Turtle Browser", version: config.version, engine: engine.state });
  });

  api.get("/status", (_req, res) => {
    res.json({ authRequired: auth.required, version: config.version });
  });

  api.post("/login", (req, res) => {
    const ip = req.ip || "unknown";
    if (auth.isLockedOut(ip)) {
      return res.status(429).json({ error: "Too many wrong codes. Wait a few minutes and try again." });
    }
    const code = req.body && typeof req.body.code === "string" ? req.body.code.trim() : "";
    if (!auth.checkCode(code)) {
      auth.recordFailure(ip);
      return res.status(401).json({ error: "That access code is not right." });
    }
    auth.recordSuccess(ip);
    res.json(isSameOrigin(req) ? auth.issueToken() : auth.issueToken(Date.now(), EMBED_TOKEN_TTL_MS));
  });

  api.use((_req, res) => res.status(404).json({ error: "Not found" }));
  api.use((err, _req, res, _next) => res.status(400).json({ error: "Bad request" }));
  app.use("/api", api);

  const bookmarklet = buildBookmarklet(path.join(__dirname, "public"));
  app.get("/bookmarklet.js", (req, res) => {
    // Helps when someone says "the bookmark does nothing": shows whether the
    // tap got as far as this server. Only where from in general, never which page.
    const site = req.headers["sec-fetch-site"];
    let from = site === "same-origin" ? "the setup page" : site === "cross-site" || site === "same-site" ? "another website" : "an unknown page";
    try {
      if (!site && req.headers.referer) from = new URL(req.headers.referer).host === req.headers.host ? "the setup page" : "another website";
    } catch {}
    // Which kind of device, in the broadest terms, for when it works on one
    // and not on another. iPads usually present themselves as a Mac.
    const agent = String(req.headers["user-agent"] || "");
    const device = /iPhone/.test(agent) ? "iPhone" : /iPad|Macintosh/.test(agent) ? "iPad or Mac" : /Android/.test(agent) ? "Android" : "other device";
    log.log(`[bookmarklet] script requested from ${from} (${device})`);
    res.setHeader("Cache-Control", "no-cache");
    res.type("application/javascript").send(bookmarklet);
  });
  app.get("/bookmarklet", (_req, res) => res.sendFile(path.join(__dirname, "public", "bookmarklet.html"), { headers: { "Cache-Control": "no-cache" } }));

  app.use(
    express.static(path.join(__dirname, "public"), {
      setHeaders(res, file) {
        // The page, its script and its styles are always checked for a newer
        // version (a quick "not changed" answer when there is none), so a
        // browser can never pair a new page with an old script after an
        // update. Only the icons are kept without asking.
        res.setHeader("Cache-Control", /\.(png|svg|ico)$/.test(file) ? "public, max-age=86400" : "no-cache");
      },
    })
  );
  app.use((_req, res) => res.status(404).type("text").send("Not found"));

  const server = http.createServer(app);

  // -------------------------------------------------------- WebSocket

  const clients = new Set();
  const lastFrames = new Map(); // newest picture of each tab that is being watched
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });

  server.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url, "http://x").pathname;
    } catch {}
    // Pages served by this server may always connect. Other sites' pages (the
    // bookmarklet running inside them) may only when an access code is set:
    // then the connection is useless without signing in. With no code, any
    // website open in the same browser could otherwise drive Turtle Browser.
    if (pathname !== "/ws" || !(isSameOrigin(req) || auth.required)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => new Client(ws));
  });

  function broadcast(message) {
    const text = JSON.stringify(message);
    for (const client of clients) client.sendText(text);
  }

  function sharedData() {
    return { t: "data", bookmarks: store.get("bookmarks"), settings: store.get("settings") };
  }

  class Client {
    constructor(ws) {
      this.ws = ws;
      this.ready = false;
      this.alive = true;
      this.tab = null;
      this.viewport = { w: 1280, h: 720, scale: 1, touch: false };
      this.frame = null; // newest frame not yet sent
      this.awaitingAck = false;
      this.ackTimer = null;
      this.helloTimer = setTimeout(() => ws.close(4001, "hello timeout"), HELLO_TIMEOUT_MS);

      ws.on("message", (data, isBinary) => this.onMessage(data, isBinary));
      ws.on("pong", () => (this.alive = true));
      ws.on("close", () => this.onClose());
      ws.on("error", NOOP);
    }

    sendText(text) {
      if (this.ready && this.ws.readyState === 1) this.ws.send(text);
    }

    send(message) {
      if (this.ws.readyState === 1) this.ws.send(JSON.stringify(message));
    }

    onMessage(data, isBinary) {
      if (isBinary) return;
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!m || typeof m.t !== "string") return;
      if (!this.ready) {
        if (m.t === "hello") this.onHello(m);
        return;
      }
      const handler = HANDLERS[m.t];
      if (!handler) return;
      try {
        handler(this, m);
      } catch (err) {
        log.error("[ws] error handling", m.t, err && err.message);
      }
    }

    onHello(m) {
      clearTimeout(this.helloTimer);
      if (!auth.verifyToken(m.token)) {
        this.send({ t: "denied" });
        this.ws.close(4003, "sign in required");
        return;
      }
      this.ready = true;
      clients.add(this);
      engine.setClientCount(clients.size);
      engine.setLocale({ languages: m.langs, timezone: m.tz });
      if (m.vp) this.viewport = this.cleanViewport(m.vp);

      let tab = engine.get(m.last);
      if (!tab) tab = [...engine.tabs.values()].sort((a, b) => b.lastActive - a.lastActive)[0];
      if (!tab) tab = engine.createTab();

      this.send({
        t: "init",
        tabs: engine.list(),
        active: tab ? tab.id : 0,
        engine: { state: engine.state, error: engine.error },
        bookmarks: store.get("bookmarks"),
        settings: store.get("settings"),
        searchEngines: Object.entries(SEARCH_ENGINES).map(([id, e]) => ({ id, name: e.name })),
        server: {
          version: config.version,
          lowPower: config.lowPower,
          maxScale: config.maxScale,
          maxTabs: config.maxTabs,
          safeBrowsing: config.safeBrowsing,
          blockAds: config.blockAds,
          defaultSearch: SEARCH_ENGINES[config.defaultSearch] ? config.defaultSearch : "duckduckgo",
          storage: store.kind,
          authRequired: auth.required,
        },
      });
      if (tab) this.view(tab);
      // Start Chromium now so the first page opens sooner.
      engine.ensureBrowser().catch(NOOP);
    }

    cleanViewport(vp) {
      const settings = store.get("settings") || {};
      return {
        w: Number(vp.w),
        h: Number(vp.h),
        scale: Number(vp.scale),
        touch: Boolean(vp.touch),
        picture: settings.picture || (config.lowPower ? "fast" : "sharp"),
      };
    }

    view(tab) {
      if (this.tab === tab) return;
      this.leave();
      this.tab = tab;
      this.frame = null;
      this.awaitingAck = false;
      clearTimeout(this.ackTimer);
      this.send({ t: "active", id: tab.id, tabs: engine.list() });
      engine.setViewport(tab, this.viewport);
      // Someone else is already watching this tab: show what they see right
      // away instead of waiting for the page to change.
      const current = tab.casting ? lastFrames.get(tab.id) : null;
      engine.addViewer(tab, this);
      if (current) this.offerFrame(current);
      if (tab.dialog) this.send({ t: "dialog", id: tab.id, dialog: tab.dialog });
    }

    leave() {
      const tab = this.tab;
      if (!tab) return;
      this.tab = null;
      engine.removeViewer(tab, this);
      if (tab.viewers.size === 0) lastFrames.delete(tab.id);
    }

    // Keeps only the newest picture and sends it when the page on the other
    // end has drawn the previous one, so a slow connection never falls behind.
    offerFrame(buffer) {
      this.frame = buffer;
      this.pumpFrame();
    }

    pumpFrame() {
      if (!this.frame || this.awaitingAck || this.ws.readyState !== 1) return;
      if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        clearTimeout(this.ackTimer);
        this.ackTimer = setTimeout(() => this.pumpFrame(), 200);
        return;
      }
      const buffer = this.frame;
      this.frame = null;
      this.awaitingAck = true;
      this.ws.send(buffer, { binary: true });
      clearTimeout(this.ackTimer);
      this.ackTimer = setTimeout(() => {
        this.awaitingAck = false;
        this.pumpFrame();
      }, FRAME_ACK_TIMEOUT_MS);
    }

    onAck() {
      this.awaitingAck = false;
      clearTimeout(this.ackTimer);
      this.pumpFrame();
    }

    onClose() {
      clearTimeout(this.helloTimer);
      clearTimeout(this.ackTimer);
      this.leave();
      if (clients.delete(this)) engine.setClientCount(clients.size);
    }
  }

  // The tab a message is about: always the one this client is looking at.
  const withTab = (fn) => (client, m) => {
    if (client.tab && !client.tab.closed) fn(client, client.tab, m);
  };

  const HANDLERS = {
    resize(client, m) {
      if (!m.vp) return;
      client.viewport = client.cleanViewport(m.vp);
      if (client.tab) engine.setViewport(client.tab, client.viewport);
    },
    "tab.new"(client, m) {
      const tab = engine.createTab();
      if (!tab) {
        client.send({ t: "toast", text: `You can have up to ${config.maxTabs} tabs open. Close one first.` });
        return;
      }
      client.view(tab);
      if (typeof m.url === "string" && m.url.trim()) engine.navigate(tab, m.url).catch(NOOP);
    },
    "tab.activate"(client, m) {
      const tab = engine.get(m.id);
      if (tab) client.view(tab);
    },
    "tab.close"(_client, m) {
      const tab = engine.get(m.id);
      if (tab) engine.closeTab(tab);
    },
    nav: withTab((_c, tab, m) => {
      if (typeof m.input === "string") engine.navigate(tab, m.input).catch(NOOP);
    }),
    back: withTab((_c, tab) => engine.back(tab).catch(NOOP)),
    forward: withTab((_c, tab) => engine.forward(tab).catch(NOOP)),
    reload: withTab((_c, tab) => engine.reload(tab).catch(NOOP)),
    stop: withTab((_c, tab) => engine.stop(tab)),
    mouse: withTab((_c, tab, m) => engine.mouse(tab, m)),
    wheel: withTab((_c, tab, m) => engine.wheel(tab, m)),
    key: withTab((client, tab, m) => engine.key(tab, m, client)),
    text: withTab((_c, tab, m) => engine.insertText(tab, m.text)),
    touch: withTab((_c, tab, m) => engine.touch(tab, m)),
    dialog: withTab((_c, tab, m) => engine.replyDialog(tab, m.accept, m.text)),
    ack(client) {
      client.onAck();
    },
    "engine.retry"(client) {
      engine.crashTimes = [];
      if (client.tab && client.tab.url) engine.reload(client.tab).catch(NOOP);
      else engine.ensureBrowser().catch(NOOP);
    },
    "bookmarks.set"(_client, m) {
      store.set("bookmarks", m.bookmarks);
      broadcast(sharedData());
    },
    "settings.set"(_client, m) {
      const merged = { ...store.get("settings"), ...(m.settings && typeof m.settings === "object" ? m.settings : {}) };
      if (merged.searchEngine && !SEARCH_ENGINES[merged.searchEngine]) delete merged.searchEngine;
      store.set("settings", merged);
      broadcast(sharedData());
      for (const client of clients) {
        client.viewport = client.cleanViewport(client.viewport);
        if (client.tab) engine.setViewport(client.tab, client.viewport);
      }
    },
    "history.get"(client) {
      client.send({ t: "history", items: store.get("history") });
    },
    "history.clear"(client) {
      store.set("history", []);
      client.send({ t: "history", items: [] });
    },
  };

  // ---------------------------------------------- engine -> the pages

  engine.on("tabs", () => broadcast({ t: "tabs", tabs: engine.list() }));
  engine.on("state", () => broadcast({ t: "engine", state: engine.state, error: engine.error }));

  const frameCounters = new Map();
  engine.on("frame", (tab, base64, meta) => {
    if (tab.viewers.size === 0) return;
    const jpeg = Buffer.from(base64, "base64");
    const seq = ((frameCounters.get(tab.id) || 0) + 1) >>> 0;
    frameCounters.set(tab.id, seq);
    const int = (n) => (Number.isFinite(n) ? Math.max(-2147483648, Math.min(2147483647, Math.round(n))) : 0);
    const buffer = Buffer.allocUnsafe(FRAME_HEADER_BYTES + jpeg.length);
    buffer.writeUInt32LE(1, 0); // message kind: picture
    buffer.writeUInt32LE(tab.id, 4);
    buffer.writeUInt32LE(seq, 8);
    // Where the page is scrolled to and how far it is zoomed in this picture.
    buffer.writeInt32LE(int(meta.scrollOffsetX), 12);
    buffer.writeInt32LE(int(meta.scrollOffsetY), 16);
    buffer.writeInt32LE(int((meta.pageScaleFactor || 1) * 1000), 20);
    jpeg.copy(buffer, FRAME_HEADER_BYTES);
    lastFrames.set(tab.id, buffer);
    for (const viewer of tab.viewers) viewer.offerFrame(buffer);
  });

  engine.on("popup", (tab, opener) => {
    for (const viewer of [...opener.viewers]) viewer.view(tab);
  });

  engine.on("closed", (tab) => {
    frameCounters.delete(tab.id);
    lastFrames.delete(tab.id);
    for (const viewer of [...tab.viewers]) {
      viewer.tab = null;
      let next = [...engine.tabs.values()].sort((a, b) => b.lastActive - a.lastActive)[0];
      if (!next) next = engine.createTab();
      if (next) viewer.view(next);
    }
    tab.viewers.clear();
  });

  engine.on("dialog", (tab) => {
    for (const viewer of tab.viewers) viewer.send({ t: "dialog", id: tab.id, dialog: tab.dialog });
  });

  engine.on("toast", ({ text, tab }) => {
    const targets = tab ? tab.viewers : clients;
    for (const client of targets) client.send({ t: "toast", text });
  });

  engine.on("clipboard", (viewer, text) => {
    if (viewer) viewer.send({ t: "clip", text });
  });

  engine.on("fields", (tab, info) => {
    for (const viewer of tab.viewers) {
      if (viewer.viewport.touch) viewer.send({ t: "fields", id: tab.id, rects: info.rects, focus: info.focus });
    }
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.ws.terminate();
        continue;
      }
      client.alive = false;
      client.ws.ping(NOOP);
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  // ----------------------------------------------------------- start

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });
  const port = server.address().port;

  const shownHost = isLoopbackHost(config.host) || config.host === "0.0.0.0" ? "localhost" : config.host;
  log.log(`Turtle Browser ${config.version} is running: http://${shownHost}:${port}`);
  if (generatedCode) {
    log.log(`Access code for this run: ${generatedCode}`);
    log.log("Set the ACCESS_CODE environment variable to choose your own code and keep it across restarts.");
  } else if (!auth.required) {
    log.log("No access code is set, so only this computer can open it.");
  }
  log.log(
    `[config] memory ${config.memoryMB} MB (${config.lowPower ? "low-power" : "standard"} mode), ` +
      `up to ${config.maxTabs} tabs / ${config.maxLiveTabs} awake, saving to ${store.kind}` +
      `, ad blocking ${config.blockAds ? "on" : "off"}`
  );
  guard.selfTest().then((result) => log.log(`[config] family filter: ${result}`), NOOP);
  // Have the browser ready for the first visitor. A cloud instance is only
  // started because someone is opening the page, and a missing Chromium shows
  // up in the log straight away. It is shut down again if nobody connects.
  if (config.prewarm) engine.ensureBrowser().catch(() => log.error("[engine] " + engine.error));

  let closing = null;
  async function close() {
    if (!closing) {
      closing = (async () => {
        clearInterval(heartbeat);
        for (const client of clients) client.ws.close(1001, "server shutting down");
        await store.flush();
        await engine.stopBrowser("shutdown");
        await proxy.close();
        await new Promise((resolve) => server.close(() => resolve()));
      })();
    }
    return closing;
  }

  return { config, server, port, engine, store, guard, auth, accessCode: config.accessCode, close };
}

if (require.main === module) {
  start()
    .then((running) => {
      const shutdown = (signal) => {
        console.log(`${signal} received, shutting down`);
        const force = setTimeout(() => process.exit(0), 8000);
        force.unref();
        running.close().finally(() => process.exit(0));
      };
      process.on("SIGTERM", () => shutdown("SIGTERM"));
      process.on("SIGINT", () => shutdown("SIGINT"));
    })
    .catch((err) => {
      console.error("Turtle Browser could not start:", err);
      process.exit(1);
    });
}

module.exports = { start };
