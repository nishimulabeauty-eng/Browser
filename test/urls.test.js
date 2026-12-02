"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveInput, isHttpUrl } = require("../src/urls");

test("web addresses are opened as typed", () => {
  assert.equal(resolveInput("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(resolveInput("  http://example.com  "), "http://example.com/");
  assert.equal(resolveInput("example.com"), "https://example.com/");
  assert.equal(resolveInput("en.wikipedia.org/wiki/Turtle"), "https://en.wikipedia.org/wiki/Turtle");
  assert.equal(resolveInput("example.com:8443/x"), "https://example.com:8443/x");
});

test("local addresses default to http", () => {
  assert.equal(resolveInput("localhost:3000"), "http://localhost:3000/");
  assert.equal(resolveInput("192.168.1.10:8080/admin"), "http://192.168.1.10:8080/admin");
  assert.equal(resolveInput("[::1]:9000"), "http://[::1]:9000/");
});

test("words become a search, with the chosen engine", () => {
  assert.equal(resolveInput("how do turtles breathe"), "https://duckduckgo.com/?q=how%20do%20turtles%20breathe&kp=1");
  assert.equal(resolveInput("turtles", { safe: false }), "https://duckduckgo.com/?q=turtles");
  assert.equal(resolveInput("turtles", { engine: "bing", safe: false }), "https://www.bing.com/search?q=turtles");
  assert.equal(resolveInput("turtles", { engine: "nope", safe: false }), "https://duckduckgo.com/?q=turtles");
  assert.match(resolveInput("what is node.js"), /^https:\/\/duckduckgo\.com\/\?q=what%20is%20node\.js/);
  assert.match(resolveInput("hello.world"), /^https:\/\/hello\.world\//);
  assert.match(resolveInput("v1.2"), /duckduckgo/);
});

test("addresses a server-side browser must never open become searches", () => {
  for (const input of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "view-source:https://example.com", "data:text/html,<h1>x</h1>", "about:blank", "ftp://example.com/"]) {
    const url = resolveInput(input);
    assert.ok(url.startsWith("https://duckduckgo.com/?q="), `${input} -> ${url}`);
  }
});

test("empty input opens nothing", () => {
  assert.equal(resolveInput(""), null);
  assert.equal(resolveInput("   "), null);
  assert.equal(resolveInput(undefined), null);
});

test("isHttpUrl", () => {
  assert.equal(isHttpUrl("https://example.com/"), true);
  assert.equal(isHttpUrl("about:blank"), false);
  assert.equal(isHttpUrl("file:///x"), false);
  assert.equal(isHttpUrl(""), false);
});
