"use strict";
// Access-code sign-in. The code lives in the ACCESS_CODE environment
// variable; signing in returns a token the page keeps in its own storage.

const crypto = require("crypto");

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Sign-ins made by the bookmarklet from inside another site's page are kept short.
const EMBED_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 8;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;

function digest(text) {
  return crypto.createHash("sha256").update(String(text)).digest();
}

class Auth {
  constructor({ accessCode, log = console }) {
    this.required = Boolean(accessCode);
    this.accessCode = accessCode || "";
    // Tokens are signed with a key derived from the code, so they keep
    // working across restarts and stop working when the code is changed.
    this.key = digest("turtle-browser-session:" + this.accessCode);
    this.failures = new Map();
    this.log = log;
  }

  checkCode(code) {
    if (!this.required) return true;
    return crypto.timingSafeEqual(digest(code), digest(this.accessCode));
  }

  sign(expires) {
    return crypto.createHmac("sha256", this.key).update("v1." + expires).digest("base64url");
  }

  issueToken(now = Date.now(), ttl = TOKEN_TTL_MS) {
    const expires = now + ttl;
    return { token: `v1.${expires}.${this.sign(expires)}`, expires };
  }

  verifyToken(token, now = Date.now()) {
    if (!this.required) return true;
    if (typeof token !== "string" || token.length > 200) return false;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return false;
    const expires = Number(parts[1]);
    if (!Number.isSafeInteger(expires) || expires < now) return false;
    const expected = Buffer.from(this.sign(expires));
    const given = Buffer.from(parts[2]);
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  }

  // Slows down guessing: a handful of wrong codes locks that address out
  // for a few minutes.
  isLockedOut(ip, now = Date.now()) {
    const entry = this.failures.get(ip);
    if (!entry) return false;
    if (now - entry.first > FAILURE_WINDOW_MS) {
      this.failures.delete(ip);
      return false;
    }
    return entry.count >= MAX_FAILURES;
  }

  recordFailure(ip, now = Date.now()) {
    const entry = this.failures.get(ip);
    if (!entry || now - entry.first > FAILURE_WINDOW_MS) {
      if (this.failures.size > 5000) this.failures.clear();
      this.failures.set(ip, { first: now, count: 1 });
    } else {
      entry.count += 1;
    }
  }

  recordSuccess(ip) {
    this.failures.delete(ip);
  }
}

function randomCode() {
  // Easy to read aloud and type on a phone: no 0/O or 1/l.
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(12);
  let out = "";
  for (let i = 0; i < 12; i++) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i % 4 === 3 && i < 11) out += "-";
  }
  return out;
}

module.exports = { Auth, randomCode, TOKEN_TTL_MS, EMBED_TOKEN_TTL_MS };
