"use strict";
// Talks to a running Turtle Browser the same way the web page does.
const WebSocket = require("ws");

const FRAME_HEADER_BYTES = 24;

class TestClient {
  constructor(port, { origin } = {}) {
    this.port = port;
    this.origin = origin;
    this.tabs = [];
    this.active = 0;
    this.frames = 0;
    this.lastFrame = null;
    this.messages = [];
    this.init = null;
    this.denied = false;
    this.closed = false;
    this.refused = false;
  }

  open(hello = {}) {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws`, this.origin ? { origin: this.origin } : undefined);
      this.ws = ws;
      ws.on("unexpected-response", (_req, res) => {
        this.refused = res.statusCode;
        resolve(this);
      });
      ws.on("error", () => resolve(this));
      ws.on("close", () => {
        this.closed = true;
        resolve(this);
      });
      ws.on("open", () => this.send({ t: "hello", vp: { w: 900, h: 600, scale: 1, touch: false }, ...hello }));
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          this.frames += 1;
          this.lastFrame = data;
          this.send({ t: "ack" });
          return;
        }
        const m = JSON.parse(data.toString());
        this.messages.push(m);
        if (m.t === "init") {
          this.init = m;
          this.tabs = m.tabs;
          this.active = m.active;
          resolve(this);
        } else if (m.t === "tabs") this.tabs = m.tabs;
        else if (m.t === "active") {
          this.active = m.id;
          if (m.tabs) this.tabs = m.tabs;
        }
        else if (m.t === "denied") this.denied = true;
      });
    });
  }

  send(message) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(message));
  }

  get tab() {
    return this.tabs.find((t) => t.id === this.active) || null;
  }

  last(type) {
    return this.messages.filter((m) => m.t === type).pop() || null;
  }

  click(x, y) {
    this.send({ t: "mouse", k: "move", x, y, b: -1, bs: 0, c: 0, m: 0 });
    this.send({ t: "mouse", k: "down", x, y, b: 0, bs: 1, c: 1, m: 0 });
    this.send({ t: "mouse", k: "up", x, y, b: 0, bs: 0, c: 1, m: 0 });
  }

  press(key, code = key, kc = 0, m = 0) {
    this.send({ t: "key", k: "down", key, code, kc, m });
    this.send({ t: "key", k: "up", key, code, kc, m });
  }

  type(text) {
    for (const ch of text) this.press(ch, "Key" + ch.toUpperCase(), ch.toUpperCase().charCodeAt(0));
  }

  close() {
    return new Promise((resolve) => {
      if (!this.ws || this.ws.readyState === 3) return resolve();
      this.ws.once("close", resolve);
      this.ws.close();
    });
  }
}

/** Waits until check() returns something truthy. */
async function until(check, what, timeoutMs = 15000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

module.exports = { TestClient, until, FRAME_HEADER_BYTES };
