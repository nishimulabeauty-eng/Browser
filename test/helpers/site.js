"use strict";
// A small stand-in website for the tests, so they need no internet.
const http = require("http");

const ICON = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHUlEQVQ4T2Nk+M/wn4ECwDhqAMOoAQyjBjAMDwMAQ2kQAZcTbM8AAAAASUVORK5CYII=", "base64");

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>` +
    `<body style="font:18px sans-serif;margin:24px">${body}</body></html>`;
}

const PAGES = {
  "/": page("Test Home", `
    <h1>Test Home</h1>
    <form action="/search"><input id="q" name="q" style="font-size:18px;width:260px"> <button id="go">Search</button></form>
    <p><a id="second" href="/second">Second page</a> <a id="pop" href="/popup" target="_blank">New tab</a></p>
    <p><button id="confirm" onclick="document.getElementById('out').textContent = confirm('Sure?') ? 'yes' : 'no'">Confirm</button> <span id="out"></span></p>
    <p id="words">Copy these words.</p>
    <div style="height:2400px;background:linear-gradient(#efe,#69c)"></div>`),
  "/second": page("Second Page", `<h1>Second page</h1><a id="home" href="/">home</a>`),
  "/popup": page("Popup Page", `<h1>Popup page</h1>`),
};

function createSite() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://site");
    requests.push(url.pathname);
    if (url.pathname === "/favicon.ico") {
      res.setHeader("content-type", "image/png");
      return res.end(ICON);
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (url.pathname === "/search") {
      const q = (url.searchParams.get("q") || "").replace(/</g, "&lt;");
      return res.end(page("Results: " + q, `<h1>${q}</h1>`));
    }
    if (PAGES[url.pathname]) return res.end(PAGES[url.pathname]);
    res.statusCode = 404;
    res.end(page("Not found", "<h1>404</h1>"));
  });
  return {
    requests,
    listen: () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { createSite };
