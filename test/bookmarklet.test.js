"use strict";
// The bookmarklet: Turtle Browser drawn straight into some other page.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { buildBookmarklet } = require("../src/embed");
const { start } = require("../server");
const { createSite } = require("./helpers/site");
const { until } = require("./helpers/client");

const quiet = { log() {}, warn() {}, error() {} };

test("the bookmarklet script carries the whole interface and opens no frame", () => {
  const source = buildBookmarklet();
  assert.doesNotThrow(() => new vm.Script(source), "it must be valid JavaScript");
  assert.match(source, /attachShadow\(\{ mode: "closed" \}\)/);
  assert.match(source, /id=\\"address\\"/, "the page markup is included");
  assert.match(source, /--accent: #69d3a2/, "the styles are included");
  assert.match(source, /const embed = typeof TURTLE_EMBED/, "the app code is included");
  assert.doesNotMatch(source, /iframe/i);
  assert.doesNotMatch(source, /<script/i);
});

test("tapping the bookmarklet on another site draws a working browser into that page", { timeout: 120000 }, async (t) => {
  if (!process.env.PUPPETEER_CACHE_DIR) process.env.PUPPETEER_CACHE_DIR = path.join(__dirname, "..", ".cache", "puppeteer");
  const puppeteer = require("puppeteer");
  const chromium = process.env.CHROMIUM_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || (await puppeteer.executablePath({ headless: "shell" }).catch(() => ""));
  if (!chromium || !fs.existsSync(chromium)) return t.skip("no Chromium installed");

  const site = createSite();
  const sitePort = await site.listen();
  // "Some other website": a different origin from the Turtle Browser server.
  const other = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/strict") res.setHeader("content-security-policy", "script-src 'self'");
    res.end(`<!doctype html><title>Other site</title><style>* { color: red !important; letter-spacing: 9px; } input { width: 5px !important; }</style>
      <h1>Other site</h1><script>window.seen = []; for (const type of ["keydown", "click", "pointerdown"]) document.addEventListener(type, () => window.seen.push(type));</script>`);
  });
  await new Promise((resolve) => other.listen(0, "localhost", resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "turtle-test-"));
  const app = await start({ PATH: process.env.PATH, HOME: process.env.HOME, PORT: "0", HOST: "127.0.0.1", ACCESS_CODE: "green-turtle-42", CHROMIUM_PATH: chromium, DATA_DIR: dataDir, SAFE_BROWSING: "off", ALLOW_PRIVATE_NETWORK: "1", LOW_POWER: "0" }, quiet);
  const visitor = await puppeteer.launch({ executablePath: chromium, headless: "shell", args: ["--no-sandbox"] });
  t.after(async () => {
    await visitor.close();
    await app.close();
    await site.close();
    await new Promise((resolve) => other.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const page = await visitor.newPage();
  await page.setViewport({ width: 1100, height: 720 });
  // The panel's shadow root is closed. Open it here only so the test can look inside.
  await page.evaluateOnNewDocument(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      window.requestedMode = init.mode;
      return attach.call(this, { ...init, mode: "open" });
    };
  });
  const messages = [];
  page.on("dialog", (dialog) => {
    messages.push(dialog.message());
    dialog.accept().catch(() => {});
  });
  const inPanel = (fn, arg) => page.evaluate(`(${fn})(document.documentElement.lastElementChild.shadowRoot, ${JSON.stringify(arg)})`);

  // The setup page hands out the bookmark code...
  const setup = await page.goto(`http://127.0.0.1:${app.port}/bookmarklet`);
  assert.match(setup.headers()["content-security-policy"], /script-src 'self' 'unsafe-inline'/, "bookmarklets may run on the setup page");
  const code = await page.$eval("#code", (box) => box.value);
  assert.match(code, /^javascript:[A-Za-z0-9%().'!*~_-]+$/, "the code is plain enough to survive being pasted into a bookmark");
  assert.ok(decodeURIComponent(code).includes(`s.src='http://127.0.0.1:${app.port}/bookmarklet.js'`), code);
  // Run the way a strict browser (Safari) runs a bookmark: as a javascript:
  // address that the page's own security policy applies to.
  const tap = () => page.evaluate((address) => { location.href = address; }, code);

  // ...and tapping the bookmark there confirms that it was saved correctly.
  await tap();
  await until(() => page.$eval("#bookmark-test", (box) => box.classList.contains("ok")), "the setup page to confirm the bookmark");
  assert.equal(await page.evaluate(() => typeof window.__turtleBrowserPanel), "undefined");

  // Turtle Browser's own page keeps its strict policy: scripts only from the server.
  const own = await page.goto(`http://127.0.0.1:${app.port}/`);
  assert.doesNotMatch(own.headers()["content-security-policy"], /unsafe-inline/);
  await page.waitForSelector("#login-code", { visible: true });
  await page.type("#login-code", "green-turtle-42");
  await page.click("#login-form .primary");
  await page.waitForSelector("#menu-button", { visible: true });
  assert.equal(await page.$eval("#menu-bookmarklet", (item) => item.hidden), false);

  // A site that forbids added scripts gets a message instead of silence.
  const direct = () => page.evaluate(decodeURIComponent(code.slice("javascript:".length)));
  await page.goto(`http://localhost:${other.address().port}/strict`);
  await direct();
  await until(() => messages.length === 1, "the blocked message");
  assert.match(messages.pop(), /cannot be added to this page/);

  await page.goto(`http://localhost:${other.address().port}/`);
  await tap();
  await page.waitForSelector(">>> #login-code", { visible: true });
  assert.equal(await page.evaluate(() => window.requestedMode), "closed");
  assert.equal(page.frames().length, 1, "no frame was added to the page");

  // Sign in, then open a site.
  await page.type(">>> #login-code", "green-turtle-42");
  await page.click(">>> #login-form .primary");
  await page.waitForSelector(">>> #start-input", { visible: true });
  assert.equal(await inPanel((r) => r.getElementById("menu-bookmarklet").hidden), true);
  // The other site's styles do not reach into the panel.
  const look = await inPanel((r) => ({ spacing: getComputedStyle(r.getElementById("address")).letterSpacing, color: getComputedStyle(r.getElementById("address")).color, width: r.getElementById("address").offsetWidth }));
  assert.equal(look.spacing, "normal");
  assert.notEqual(look.color, "rgb(255, 0, 0)");
  assert.ok(look.width > 300, "address bar width " + look.width);

  await page.type(">>> #start-input", `127.0.0.1:${sitePort}`);
  await page.keyboard.press("Enter");
  const remote = () => [...app.engine.tabs.values()].find((tab) => tab.viewers.size && tab.page);
  await until(() => remote() && remote().title === "Test Home" && !remote().loading, "the site to load in the cloud browser");
  await until(() => inPanel((r) => r.getElementById("notice").hidden && r.getElementById("start").hidden && r.getElementById("screen").width > 300), "its picture to be drawn into the page");

  // Click and type in the streamed page.
  const screen = await inPanel((r) => { const b = r.getElementById("screen").getBoundingClientRect(); return { x: b.x, y: b.y }; });
  const field = await remote().page.evaluate(() => { const b = document.getElementById("q").getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; });
  await page.mouse.click(screen.x + field.x, screen.y + field.y);
  await page.keyboard.type("turtles");
  await until(() => remote().page.evaluate(() => document.getElementById("q").value === "turtles"), "the typing to arrive");
  await page.keyboard.press("Enter");
  await until(() => remote().title === "Results: turtles", "the search to run");

  // The site underneath did not see any of it.
  assert.deepEqual(await page.evaluate(() => window.seen), []);
  // The sign-in is kept for this browser tab only.
  assert.equal(await page.evaluate(() => localStorage.getItem("turtle.token")), null);
  assert.match(await page.evaluate(() => sessionStorage.getItem("turtle.token")), /^v1\./);

  // A second tap closes it and disconnects from the server.
  await tap();
  await until(() => page.evaluate(() => !window.__turtleBrowserPanel && !document.documentElement.lastElementChild.shadowRoot), "the panel to close");
  await until(() => [...app.engine.tabs.values()].every((tab) => tab.viewers.size === 0), "the panel to disconnect");
});
