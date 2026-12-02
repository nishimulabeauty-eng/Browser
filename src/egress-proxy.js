"use strict";
// A small forward proxy that only this server's Chromium talks to.
// Chromium is started with --proxy-server pointing here, so every page
// request passes the Guard before leaving the machine.

const http = require("http");
const net = require("net");

const CONNECT_TIMEOUT_MS = 15000;
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
]);

const BLOCK_TITLES = {
  "ads": "Ad or tracker blocked",
  "safe-browsing": "Blocked by the family filter",
  "private-network": "Private network addresses are blocked",
  "dns": "Site not found",
  "invalid": "Invalid address",
};

function blockPage(reason, host) {
  const title = BLOCK_TITLES[reason] || "Blocked";
  const safeHost = String(host).replace(/[^a-z0-9.:\-\[\]]/gi, "");
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
    `<body style="font:16px system-ui,sans-serif;margin:15vh auto;max-width:32em;padding:0 1.5em;color:#223">` +
    `<h1 style="font-size:1.4em">${title}</h1><p>Turtle Browser did not open <b>${safeHost}</b>.</p></body>`;
}

function splitHostPort(authority, defaultPort) {
  const m = String(authority).match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

class EgressProxy {
  constructor({ guard, log = console }) {
    this.guard = guard;
    this.log = log;
    this.sockets = new Set();
    this.server = http.createServer((req, res) => this.onRequest(req, res));
    this.server.on("connect", (req, socket, head) => this.onConnect(req, socket, head));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    this.server.on("clientError", (_err, socket) => socket.destroy());
    this.port = 0;
    this.listening = null;
  }

  listen() {
    if (!this.listening) {
      this.listening = new Promise((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(0, "127.0.0.1", () => {
          this.port = this.server.address().port;
          resolve(this.port);
        });
      });
    }
    return this.listening;
  }

  // HTTPS and WebSocket traffic: Chromium asks for a raw tunnel.
  async onConnect(req, client, head) {
    client.on("error", () => client.destroy());
    const target = splitHostPort(req.url, 443);
    if (!target) return client.end("HTTP/1.1 400 Bad Request\r\n\r\n");

    let verdict;
    try {
      verdict = await this.guard.check(target.host);
    } catch {
      verdict = { ok: false, reason: "dns" };
    }
    if (client.destroyed) return;
    if (!verdict.ok) {
      const status = verdict.reason === "dns" ? "502 Bad Gateway" : "403 Forbidden";
      return client.end(`HTTP/1.1 ${status}\r\nX-Turtle-Block: ${verdict.reason}\r\n\r\n`);
    }

    let established = false;
    const upstream = net.connect({ host: verdict.address, port: target.port, family: verdict.family });
    upstream.setTimeout(CONNECT_TIMEOUT_MS);
    upstream.once("timeout", () => upstream.destroy(new Error("connect timeout")));
    upstream.once("connect", () => {
      established = true;
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => {
      if (!established && !client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      else client.destroy();
    });
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  }

  // Plain http:// pages arrive as ordinary proxy requests.
  async onRequest(req, res) {
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== "http:") {
      res.writeHead(400).end();
      return;
    }

    let verdict;
    try {
      verdict = await this.guard.check(url.hostname);
    } catch {
      verdict = { ok: false, reason: "dns" };
    }
    if (!verdict.ok) {
      const body = blockPage(verdict.reason, url.hostname);
      res.writeHead(verdict.reason === "dns" ? 502 : 403, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "x-turtle-block": verdict.reason,
      });
      res.end(body);
      return;
    }

    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(name)) headers[name] = value;
    }
    headers.host = url.host;

    const upstream = http.request({
      host: verdict.address,
      family: verdict.family,
      port: url.port || 80,
      method: req.method,
      path: url.pathname + url.search,
      headers,
      setHost: false,
      timeout: CONNECT_TIMEOUT_MS * 2,
    });
    upstream.on("response", (answer) => {
      const out = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        if (!HOP_BY_HOP.has(name)) out[name] = value;
      }
      res.writeHead(answer.statusCode, answer.statusMessage, out);
      answer.pipe(res);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    if (!this.listening) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.listening = null;
  }
}

module.exports = { EgressProxy, blockPage };
