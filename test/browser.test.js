"use strict";
// End-to-end tests: start Turtle Browser with a real Chromium, connect the way
// the web page does, and browse a local test site.
//
// They are skipped when no Chromium is installed. To use a specific one:
//   CHROMIUM_PATH=/path/to/chrome npm test
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { start } = require("../server");
const { createSite } = require("./helpers/site");
const { TestClient, until, FRAME_HEADER_BYTES } = require("./helpers/client");

// Which Chromium to test with: CHROMIUM_PATH if given, otherwise the one
// that `npm install` downloaded.
async function findChromium() {
  const fromEnv = process.env.CHROMIUM_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
  if (fromEnv) return fs.existsSync(fromEnv) ? fromEnv : null;
  try {
    if (!process.env.PUPPETEER_CACHE_DIR) process.env.PUPPETEER_CACHE_DIR = path.join(__dirname, "..", ".cache", "puppeteer");
    const bundled = await require("puppeteer").executablePath({ headless: "shell" });
    return fs.existsSync(bundled) ? bundled : null;
  } catch {
    return null;
  }
}

let chromium = null;
const quiet = { lines: [], log(...a) { this.lines.push(a.join(" ")); }, warn(...a) { this.lines.push(a.join(" ")); }, error(...a) { this.lines.push(a.join(" ")); } };

test.before(async () => {
  chromium = await findChromium();
});

/** Skips the calling test when there is no Chromium to drive. */
function needsChromium(t) {
  if (!chromium) t.skip("no Chromium installed");
  return Boolean(chromium);
}

function launch(extra = {}) {
  const dataDir = extra.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "turtle-test-"));
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PORT: "0",
    HOST: "127.0.0.1",
    CHROMIUM_PATH: chromium,
    DATA_DIR: dataDir,
    SAFE_BROWSING: "off",
    ALLOW_PRIVATE_NETWORK: "1",
    LOW_POWER: "0",
    ...extra,
  };
  return start(env, quiet).then((app) => Object.assign(app, { dataDir }));
}

const liveTab = (app, id) => app.engine.get(id);
const centerOf = (app, id, selector) =>
  liveTab(app, id).page.evaluate((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, selector);

test("browsing", { timeout: 120000 }, async (t) => {
  if (!needsChromium(t)) return;
  const site = createSite();
  const sitePort = await site.listen();
  const home = `http://127.0.0.1:${sitePort}/`;
  const app = await launch();
  const client = await new TestClient(app.port).open({ langs: "en-GB,en", tz: "Europe/London" });
  t.after(async () => {
    await client.close();
    await app.close();
    await site.close();
    fs.rmSync(app.dataDir, { recursive: true, force: true });
  });

  await t.test("a new browser starts with one empty tab", () => {
    assert.equal(client.init.tabs.length, 1);
    assert.equal(client.tab.state, "empty");
    assert.equal(client.init.server.authRequired, false);
  });

  await t.test("opening a page streams its picture, title and icon", async () => {
    client.send({ t: "nav", input: `127.0.0.1:${sitePort}` });
    await until(() => client.tab.title === "Test Home" && !client.tab.loading, "the page to load");
    await until(() => client.frames > 0, "a picture");
    assert.equal(client.tab.url, home);
    assert.equal(client.tab.state, "live");
    const frame = client.lastFrame;
    assert.equal(frame.readUInt32LE(0), 1);
    assert.equal(frame.readUInt32LE(4), client.active);
    assert.equal(frame.readInt32LE(20), 1000, "zoom is 100%");
    assert.deepEqual([...frame.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + 3)], [0xff, 0xd8, 0xff], "the picture is a JPEG");
    await until(() => client.tab.favicon.startsWith("data:image/png;base64,"), "the site icon");
    const seen = await liveTab(app, client.active).page.evaluate(() => ({ ua: navigator.userAgent, lang: navigator.language, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, w: innerWidth, h: innerHeight }));
    assert.doesNotMatch(seen.ua, /Headless/);
    assert.equal(seen.lang, "en-GB");
    assert.equal(seen.tz, "Europe/London");
    assert.deepEqual([seen.w, seen.h], [900, 600]);
  });

  await t.test("clicking, typing and Enter reach the page", async () => {
    const q = await centerOf(app, client.active, "#q");
    client.click(q.x, q.y);
    client.type("turtles");
    client.send({ t: "text", text: " 乌龟" });
    await until(() => liveTab(app, client.active).page.evaluate(() => document.getElementById("q").value === "turtles 乌龟"), "the typed text");
    client.press("Enter", "Enter", 13);
    await until(() => client.tab.title === "Results: turtles 乌龟", "the results page");
    assert.match(client.tab.url, /\/search\?q=turtles\+/);
    assert.equal(client.tab.canBack, true);
  });

  await t.test("back and forward", async () => {
    client.send({ t: "back" });
    await until(() => client.tab.url === home && client.tab.canForward, "going back");
    assert.equal(client.tab.canBack, false);
    client.send({ t: "forward" });
    await until(() => /\/search/.test(client.tab.url) && !client.tab.canForward, "going forward");
    client.send({ t: "back" });
    await until(() => client.tab.url === home && client.tab.title === "Test Home", "going back again");
  });

  await t.test("the mouse wheel scrolls and the picture reports where", async () => {
    client.send({ t: "wheel", x: 300, y: 300, dx: 0, dy: 500, m: 0 });
    await until(() => client.lastFrame.readInt32LE(16) === 500, "the scrolled picture");
    client.send({ t: "wheel", x: 300, y: 300, dx: 0, dy: -500, m: 0 });
    await until(() => client.lastFrame.readInt32LE(16) === 0, "scrolling back");
  });

  await t.test("copy sends the selected text to the person's clipboard", async () => {
    await liveTab(app, client.active).page.evaluate(() => getSelection().selectAllChildren(document.getElementById("words")));
    client.press("c", "KeyC", 67, 2);
    await until(() => client.last("clip"), "the copied text");
    assert.equal(client.last("clip").text, "Copy these words.");
  });

  await t.test("page dialogs are shown and answered", async () => {
    const button = await centerOf(app, client.active, "#confirm");
    client.click(button.x, button.y);
    await until(() => client.last("dialog") && client.last("dialog").dialog, "the dialog");
    assert.deepEqual(client.last("dialog").dialog, { kind: "confirm", message: "Sure?", value: "" });
    client.send({ t: "dialog", accept: true });
    await until(() => liveTab(app, client.active).page.evaluate(() => document.getElementById("out").textContent === "yes"), "the answer to arrive");
  });

  await t.test("links that open a new window become a new tab", async () => {
    const first = client.active;
    const link = await centerOf(app, first, "#pop");
    client.click(link.x, link.y);
    await until(() => client.tabs.length === 2 && client.active !== first && client.tab.title === "Popup Page", "the new tab");
    await until(() => client.lastFrame.readUInt32LE(4) === client.active, "the new tab's picture");
    client.send({ t: "tab.close", id: client.active });
    await until(() => client.tabs.length === 1 && client.active === first, "returning to the first tab");
    await until(() => client.lastFrame.readUInt32LE(4) === first, "the first tab's picture again");
  });

  await t.test("words in the address bar become a search", async () => {
    client.send({ t: "tab.new", url: "how do turtles breathe" });
    await until(() => client.tabs.length === 2 && client.tab.url.startsWith("https://duckduckgo.com/?q=how%20do%20turtles"), "the search to start");
    assert.equal(client.tab.state !== "empty", true);
    client.send({ t: "tab.close", id: client.active });
    await until(() => client.tabs.length === 1, "the tab to close");
  });

  await t.test("bookmarks, settings and history are kept", async () => {
    client.send({ t: "bookmarks.set", bookmarks: [{ title: "Home", url: home }, { title: "bad", url: "javascript:1" }] });
    client.send({ t: "settings.set", settings: { searchEngine: "brave", junk: 1 } });
    await until(() => client.last("data") && client.last("data").settings.searchEngine === "brave", "the saved settings");
    assert.deepEqual(client.last("data").bookmarks, [{ title: "Home", url: home }]);
    client.send({ t: "history.get" });
    await until(() => client.last("history"), "the history");
    const visited = client.last("history").items.map((h) => h.title);
    assert.ok(visited.includes("Test Home") && visited.includes("Popup Page"), visited.join(", "));
    client.send({ t: "nav", input: "sea turtles" });
    await until(() => client.tab.url.startsWith("https://search.brave.com/search?q=sea%20turtles"), "the chosen search engine to be used");
    client.send({ t: "nav", input: home });
    await until(() => client.tab.title === "Test Home", "the home page");
  });

  await t.test("a crashed page can be reloaded", async () => {
    liveTab(app, client.active).cdp.send("Page.crash").catch(() => {});
    await until(() => client.tab.state === "crashed", "the crash to be noticed");
    client.send({ t: "reload" });
    await until(() => client.tab.state === "live" && client.tab.title === "Test Home" && !client.tab.loading, "the reload");
  });

  await t.test("if the whole browser dies it is started again", async () => {
    const before = client.frames;
    app.engine.browser.process().kill("SIGKILL");
    await until(() => client.messages.some((m) => m.t === "engine" && m.state === "stopped"), "the loss to be noticed");
    await until(() => app.engine.state === "ready" && client.tab.state === "live" && client.tab.title === "Test Home" && !client.tab.loading, "the browser to come back");
    await until(() => client.frames > before, "a fresh picture");
  });

  await t.test("a second device shares the same tabs", async () => {
    const other = await new TestClient(app.port).open();
    assert.equal(other.active, client.active);
    await until(() => other.frames > 0 && other.lastFrame.readUInt32LE(4) === other.active, "the second device's picture");
    other.send({ t: "tab.close", id: other.active });
    await until(() => client.tabs.length === 1 && client.tab.state === "empty" && other.active === client.active, "both devices to move to a fresh tab");
    await other.close();
  });

  await t.test("with no access code, other websites cannot connect at all", async () => {
    const foreign = await new TestClient(app.port, { origin: "https://evil.example" }).open();
    assert.equal(foreign.refused, 403);
    assert.equal(foreign.init, null);
  });

  await t.test("the tab limit is enforced", async () => {
    for (let i = client.tabs.length; i < app.config.maxTabs; i++) client.send({ t: "tab.new" });
    await until(() => client.tabs.length === app.config.maxTabs, "the tabs to open");
    client.send({ t: "tab.new" });
    await until(() => client.last("toast"), "the limit message");
    assert.match(client.last("toast").text, /up to 12 tabs/);
    assert.equal(client.tabs.length, app.config.maxTabs);
  });
});

test("a server on the internet cannot be used to reach private addresses", { timeout: 60000 }, async (t) => {
  if (!needsChromium(t)) return;
  const site = createSite();
  const sitePort = await site.listen();
  const app = await launch({ ALLOW_PRIVATE_NETWORK: "0" });
  const client = await new TestClient(app.port).open();
  t.after(async () => {
    await client.close();
    await app.close();
    await site.close();
    fs.rmSync(app.dataDir, { recursive: true, force: true });
  });

  for (const address of [`http://127.0.0.1:${sitePort}/`, `http://localhost:${sitePort}/`, `http://[::1]:${sitePort}/`]) {
    client.send({ t: "nav", input: address });
    await until(() => client.tab.url === address && client.tab.title === "Private network addresses are blocked" && !client.tab.loading, "the block page for " + address);
  }
  client.send({ t: "nav", input: `https://127.0.0.1:${sitePort}/` });
  await until(() => client.tab.error, "the https address to be refused");
  assert.equal(client.tab.error.reason, "private-network");

  // Nothing typed into the address bar can read the server's own files.
  client.send({ t: "nav", input: "file:///etc/passwd" });
  await until(() => client.tab.url.startsWith("https://duckduckgo.com/?q=file"), "file: to become a search");
  assert.deepEqual(site.requests, [], "the private site was never contacted");
});

test("small servers keep only a few tabs awake", { timeout: 90000 }, async (t) => {
  if (!needsChromium(t)) return;
  const site = createSite();
  const sitePort = await site.listen();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "turtle-test-"));
  let app = await launch({ LOW_POWER: "1", MAX_LIVE_TABS: "1", DATA_DIR: dataDir });
  let client = await new TestClient(app.port).open();
  t.after(async () => {
    await client.close();
    await app.close();
    await site.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  client.send({ t: "nav", input: `127.0.0.1:${sitePort}/` });
  await until(() => client.tab.title === "Test Home", "the first page");
  const first = client.active;
  client.send({ t: "tab.new", url: `127.0.0.1:${sitePort}/second` });
  await until(() => client.tabs.length === 2 && client.tab.title === "Second Page", "the second page");
  const second = client.active;
  assert.deepEqual(client.tabs.map((x) => x.state), ["asleep", "live"]);
  assert.equal(client.init.server.lowPower, true);

  client.send({ t: "tab.activate", id: first });
  await until(() => client.active === first && client.tab.state === "live" && client.tab.title === "Test Home" && !client.tab.loading, "the first tab to wake up");
  assert.equal(client.tabs.find((x) => x.id === second).state, "asleep");

  // With nobody connected the browser is shut down to free memory...
  app.engine.config.idleShutdownMs = 300;
  await client.close();
  await until(() => app.engine.state === "stopped" && !app.engine.browser, "the idle shutdown");
  assert.ok(quiet.lines.some((line) => /browser stopped \(idle\)/.test(line)));

  // ...and the tabs are still there afterwards, even across a restart.
  await app.close();
  app = await launch({ LOW_POWER: "1", MAX_LIVE_TABS: "1", DATA_DIR: dataDir });
  client = await new TestClient(app.port).open();
  assert.deepEqual(client.init.tabs.map((x) => [x.title, x.state]), [["Test Home", "asleep"], ["Second Page", "asleep"]]);
  await until(() => client.tab.state === "live" && !client.tab.loading, "the restored tab to load");
  assert.ok(["Test Home", "Second Page"].includes(client.tab.title));
});

test("the access code keeps strangers out", { timeout: 30000 }, async (t) => {
  const app = await launch({ ACCESS_CODE: "green-turtle-42", CHROMIUM_PATH: chromium || "/nonexistent" });
  const base = `http://127.0.0.1:${app.port}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(app.dataDir, { recursive: true, force: true });
  });
  const post = (code) => fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });

  assert.deepEqual(await (await fetch(base + "/api/status")).json(), { authRequired: true, version: app.config.version });
  assert.equal((await (await fetch(base + "/api/health")).json()).ok, true);

  const anonymous = await new TestClient(app.port).open();
  assert.equal(anonymous.denied, true);
  assert.equal(anonymous.init, null);
  const forged = await new TestClient(app.port).open({ token: "v1.99999999999999.AAAA" });
  assert.equal(forged.denied, true);

  assert.equal((await post("wrong")).status, 401);
  const good = await post("green-turtle-42");
  assert.equal(good.status, 200);
  const { token } = await good.json();
  const signedIn = await new TestClient(app.port).open({ token });
  assert.equal(signedIn.denied, false);
  assert.equal(signedIn.init.server.authRequired, true);
  await signedIn.close();

  // The bookmarklet runs inside other sites' pages, so those may connect, but
  // only with a sign-in. Without one a foreign page gets nothing.
  const bookmarklet = await new TestClient(app.port, { origin: "https://some-site.example" }).open({ token });
  assert.equal(bookmarklet.refused, false);
  assert.equal(bookmarklet.init.server.authRequired, true);
  await bookmarklet.close();
  const stranger = await new TestClient(app.port, { origin: "https://evil.example" }).open();
  assert.equal(stranger.denied, true);
  assert.equal(stranger.init, null);

  // Sign-ins made from inside another site's page are short-lived.
  const preflight = await fetch(base + "/api/login", { method: "OPTIONS", headers: { origin: "https://some-site.example", "access-control-request-method": "POST" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  const embedded = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json", origin: "https://some-site.example" }, body: JSON.stringify({ code: "green-turtle-42" }) });
  const hours = ((await embedded.json()).expires - Date.now()) / 3600000;
  assert.ok(hours > 11 && hours <= 12, "embedded sign-in lasts " + hours + " hours");
  assert.ok(((await (await post("green-turtle-42")).json()).expires - Date.now()) / 86400000 > 29);

  // Guessing is slowed down.
  for (let i = 0; i < 8; i++) await post("guess-" + i);
  assert.equal((await post("green-turtle-42")).status, 429);

  // The page, script and styles are revalidated on every load so they cannot
  // get out of step after an update.
  for (const file of ["/", "/app.js", "/app.css", "/bookmarklet.js"]) {
    const res = await fetch(base + file);
    assert.equal(res.headers.get("cache-control"), "no-cache", file);
    if (file !== "/bookmarklet.js") {
      assert.ok(res.headers.get("etag"), file + " has an ETag");
      // Asked the way a browser asks when it already holds a copy.
      const status = await new Promise((resolve, reject) => {
        http.get(base + file, { headers: { "if-none-match": res.headers.get("etag") } }, (again) => {
          again.resume();
          resolve(again.statusCode);
        }).on("error", reject);
      });
      assert.equal(status, 304, file + " answers 'not changed'");
    }
  }
  assert.match((await fetch(base + "/icon.svg")).headers.get("cache-control"), /max-age=86400/);

  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  assert.match(await page.text(), /<title>Turtle Browser<\/title>/);
  assert.equal((await fetch(base + "/api/nope")).status, 404);
});

test("without an access code the browser only listens on this computer", async () => {
  const config = require("../src/config");
  assert.equal(config.load({}).host, "127.0.0.1");
  assert.equal(config.load({ ACCESS_CODE: "x" }).host, "0.0.0.0");
  assert.equal(config.load({ RENDER: "true" }).host, "0.0.0.0");
  // On a cloud host with no code set, one is generated rather than running open.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "turtle-test-"));
  const app = await start({ PORT: "0", RENDER: "true", DATA_DIR: dataDir, SAFE_BROWSING: "off" }, quiet);
  try {
    assert.match(app.accessCode, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    assert.equal(app.auth.required, true);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
