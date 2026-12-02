"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Auth, randomCode, TOKEN_TTL_MS } = require("../src/auth");

test("without an access code everything is allowed", () => {
  const auth = new Auth({ accessCode: "" });
  assert.equal(auth.required, false);
  assert.equal(auth.verifyToken(undefined), true);
  assert.equal(auth.checkCode("anything"), true);
});

test("only the right code signs in", () => {
  const auth = new Auth({ accessCode: "green-turtle" });
  assert.equal(auth.checkCode("green-turtle"), true);
  assert.equal(auth.checkCode("green-turtl"), false);
  assert.equal(auth.checkCode(""), false);
  assert.equal(auth.checkCode(undefined), false);
});

test("tokens verify, expire, and cannot be forged", () => {
  const auth = new Auth({ accessCode: "green-turtle" });
  const now = 1_800_000_000_000;
  const { token, expires } = auth.issueToken(now);
  assert.equal(expires, now + TOKEN_TTL_MS);
  assert.equal(auth.verifyToken(token, now + 1000), true);
  assert.equal(auth.verifyToken(token, expires + 1), false);

  const [v, exp, sig] = token.split(".");
  assert.equal(auth.verifyToken(`${v}.${Number(exp) + 1000}.${sig}`, now), false);
  assert.equal(auth.verifyToken(`${v}.${exp}.${sig.slice(0, -2)}AA`, now), false);
  for (const bad of ["", "v1", "v1..", "v2." + exp + "." + sig, null, 42, "x".repeat(500)]) {
    assert.equal(auth.verifyToken(bad, now), false, String(bad).slice(0, 20));
  }
});

test("tokens survive a restart but not a change of code", () => {
  const { token } = new Auth({ accessCode: "green-turtle" }).issueToken();
  assert.equal(new Auth({ accessCode: "green-turtle" }).verifyToken(token), true);
  assert.equal(new Auth({ accessCode: "blue-turtle" }).verifyToken(token), false);
});

test("repeated wrong codes lock an address out for a while", () => {
  const auth = new Auth({ accessCode: "green-turtle" });
  const now = 1_800_000_000_000;
  for (let i = 0; i < 7; i++) auth.recordFailure("1.2.3.4", now);
  assert.equal(auth.isLockedOut("1.2.3.4", now), false);
  auth.recordFailure("1.2.3.4", now);
  assert.equal(auth.isLockedOut("1.2.3.4", now), true);
  assert.equal(auth.isLockedOut("5.6.7.8", now), false);
  assert.equal(auth.isLockedOut("1.2.3.4", now + 11 * 60 * 1000), false);
  auth.recordFailure("9.9.9.9", now);
  auth.recordSuccess("9.9.9.9");
  assert.equal(auth.failures.has("9.9.9.9"), false);
});

test("generated codes are readable and different each time", () => {
  const a = randomCode();
  assert.match(a, /^[a-hj-km-np-z2-9]{4}-[a-hj-km-np-z2-9]{4}-[a-hj-km-np-z2-9]{4}$/);
  assert.notEqual(a, randomCode());
});
