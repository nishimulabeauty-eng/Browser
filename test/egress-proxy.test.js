"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const net = require("net");
const { EgressProxy } = require("../src/egress-proxy");
const { Guard } = require("../src/netguard");

const quiet = { log() {}, warn() {}, error() {} };
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

function proxyRequest(proxyPort, url) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxyPort, method: "GET", path: url, headers: { host: new URL(url).host, "proxy-connection": "keep-alive" } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function connect(proxyPort, authority) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    socket.once("data", (chunk) => resolve({ socket, reply: chunk.toString() }));
    socket.on("error", reject);
  });
}

test("the proxy forwards allowed traffic and refuses the rest", async (t) => {
  const seen = [];
  const web = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, proxyHeader: req.headers["proxy-connection"] });
    res.setHeader("content-type", "text/plain");
    res.end("hello from the site");
  });
  const echo = net.createServer((socket) => socket.on("data", (d) => socket.write("echo:" + d)));
  const webPort = await listen(web);
  const echoPort = await listen(echo);

  const open = new EgressProxy({ guard: new Guard({ safeBrowsing: false, allowPrivateNetwork: true, log: quiet }), log: quiet });
  const strict = new EgressProxy({ guard: new Guard({ safeBrowsing: false, log: quiet }), log: quiet });
  const openPort = await open.listen();
  const strictPort = await strict.listen();
  t.after(async () => {
    await open.close();
    await strict.close();
    web.close();
    echo.close();
  });

  await t.test("plain http pages are fetched for the browser", async () => {
    const res = await proxyRequest(openPort, `http://127.0.0.1:${webPort}/page?x=1`);
    assert.equal(res.status, 200);
    assert.equal(res.body, "hello from the site");
    assert.deepEqual(seen.pop(), { url: "/page?x=1", host: `127.0.0.1:${webPort}`, proxyHeader: undefined });
  });

  await t.test("tunnels carry https and websocket bytes untouched", async () => {
    const { socket, reply } = await connect(openPort, `127.0.0.1:${echoPort}`);
    assert.match(reply, /^HTTP\/1\.1 200 /);
    const answer = new Promise((resolve) => socket.once("data", (d) => resolve(d.toString())));
    socket.write("ping");
    assert.equal(await answer, "echo:ping");
    socket.destroy();
  });

  await t.test("private addresses are refused unless allowed", async () => {
    const before = seen.length;
    const page = await proxyRequest(strictPort, `http://127.0.0.1:${webPort}/secret`);
    assert.equal(page.status, 403);
    assert.equal(page.headers["x-turtle-block"], "private-network");
    assert.match(page.body, /Private network addresses are blocked/);
    assert.equal(seen.length, before, "the site must not be contacted");

    const tunnel = await connect(strictPort, `127.0.0.1:${echoPort}`);
    assert.match(tunnel.reply, /^HTTP\/1\.1 403 /);
    assert.match(tunnel.reply, /X-Turtle-Block: private-network/);
    tunnel.socket.destroy();

    const metadata = await connect(strictPort, "169.254.169.254:80");
    assert.match(metadata.reply, /^HTTP\/1\.1 403 /);
    metadata.socket.destroy();
  });

  await t.test("bad requests are rejected", async () => {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: openPort, path: "/not-a-proxy-request" }, (r) => resolve(r.statusCode));
      req.on("error", reject);
      req.end();
    });
    assert.equal(res, 400);
    const unreachable = await connect(openPort, "127.0.0.1:1");
    assert.match(unreachable.reply, /^HTTP\/1\.1 502 /);
    unreachable.socket.destroy();
  });
});
