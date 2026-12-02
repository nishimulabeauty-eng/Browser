"use strict";
// Remembers bookmarks, history, settings and open tabs.
//
// Two places it can keep them:
//   - a JSON file in DATA_DIR (the default; fine on your own computer), or
//   - a Firebase Realtime Database, when FIREBASE_DATABASE_URL and
//     FIREBASE_SERVICE_ACCOUNT are set. Use this on hosts whose disk is
//     wiped on every restart, such as Render's free plan.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const SAVE_DELAY_MS = 2500;
const LIMITS = { bookmarks: 300, history: 300, tabs: 50 };
const FIREBASE_PATH = "turtleBrowser/profile";
const FIREBASE_SCOPES = [
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/firebase.database",
].join(" ");

function cleanText(value, max) {
  return String(value === undefined || value === null ? "" : value).slice(0, max);
}

function cleanLinks(list, max, withTime) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const url = cleanText(item.url, 2048);
    if (!/^https?:\/\//i.test(url)) continue;
    const entry = { title: cleanText(item.title, 200), url };
    if (withTime) entry.at = Number.isFinite(item.at) ? item.at : Date.now();
    out.push(entry);
    if (out.length >= max) break;
  }
  return out;
}

function cleanSettings(settings) {
  const s = settings && typeof settings === "object" ? settings : {};
  const out = {};
  if (typeof s.searchEngine === "string") out.searchEngine = s.searchEngine.slice(0, 30);
  if (s.picture === "fast" || s.picture === "sharp") out.picture = s.picture;
  return out;
}

function cleanData(raw) {
  const d = raw && typeof raw === "object" ? raw : {};
  return {
    bookmarks: cleanLinks(d.bookmarks, LIMITS.bookmarks, false),
    history: cleanLinks(d.history, LIMITS.history, true),
    tabs: cleanLinks(d.tabs, LIMITS.tabs, false),
    settings: cleanSettings(d.settings),
  };
}

// Used when saved data could not be read at startup and only became readable
// later: keeps what was added in the meantime and what was stored before.
function mergeData(current, stored) {
  const union = (a, b) => {
    const seen = new Set();
    return [...a, ...b].filter((item) => !seen.has(item.url) && seen.add(item.url));
  };
  return cleanData({
    bookmarks: union(current.bookmarks, stored.bookmarks),
    history: union(current.history, stored.history),
    tabs: current.tabs.length ? current.tabs : stored.tabs,
    settings: { ...stored.settings, ...current.settings },
  });
}

class FileBackend {
  constructor(dir) {
    this.name = "file";
    this.file = path.join(dir, "turtle-browser.json");
  }

  async read() {
    try {
      return JSON.parse(await fs.promises.readFile(this.file, "utf8"));
    } catch (err) {
      // No file yet, or a file that was cut off mid-write: start fresh.
      if (err.code === "ENOENT" || err instanceof SyntaxError) return null;
      throw err;
    }
  }

  async write(data) {
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    await fs.promises.writeFile(tmp, JSON.stringify(data));
    await fs.promises.rename(tmp, this.file);
  }
}

// Talks to the Realtime Database REST API directly. Sign-in is the standard
// service-account flow: sign a short-lived JWT with the account's private
// key and exchange it at Google's token endpoint for an access token.
class FirebaseBackend {
  constructor({ databaseUrl, serviceAccount, fetchImpl = fetch }) {
    this.name = "firebase";
    this.databaseUrl = databaseUrl.replace(/\/+$/, "");
    this.account = serviceAccount;
    this.fetch = fetchImpl;
    this.token = null;
    this.tokenExpires = 0;
  }

  static parseServiceAccount(text) {
    const account = JSON.parse(text);
    if (!account || !account.client_email || !account.private_key) {
      throw new Error("service account JSON needs client_email and private_key");
    }
    return account;
  }

  signedJwt(now = Date.now()) {
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const iat = Math.floor(now / 1000);
    const tokenUri = this.account.token_uri || "https://oauth2.googleapis.com/token";
    const unsigned =
      b64({ alg: "RS256", typ: "JWT" }) + "." +
      b64({ iss: this.account.client_email, scope: FIREBASE_SCOPES, aud: tokenUri, iat, exp: iat + 3600 });
    const signature = crypto.createSign("RSA-SHA256").update(unsigned).sign(this.account.private_key, "base64url");
    return unsigned + "." + signature;
  }

  async accessToken() {
    if (this.token && Date.now() < this.tokenExpires - 60000) return this.token;
    const tokenUri = this.account.token_uri || "https://oauth2.googleapis.com/token";
    const res = await this.fetch(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: this.signedJwt(),
      }).toString(),
    });
    if (!res.ok) throw new Error("Google sign-in for Firebase failed (HTTP " + res.status + ")");
    const body = await res.json();
    this.token = body.access_token;
    this.tokenExpires = Date.now() + (Number(body.expires_in) || 3600) * 1000;
    return this.token;
  }

  async request(method, body) {
    const res = await this.fetch(`${this.databaseUrl}/${FIREBASE_PATH}.json`, {
      method,
      headers: {
        authorization: "Bearer " + (await this.accessToken()),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error("Firebase database request failed (HTTP " + res.status + ")");
    return res.json();
  }

  read() {
    return this.request("GET");
  }

  write(data) {
    return this.request("PUT", data);
  }
}

class Store {
  constructor({ backend, log = console }) {
    this.backend = backend;
    this.log = log;
    this.data = cleanData(null);
    this.timer = null;
    this.saving = Promise.resolve();
    this.ready = false;
    this.lastError = null;
  }

  static create(config, log = console) {
    if (config.firebaseDatabaseUrl && config.firebaseServiceAccount) {
      try {
        const serviceAccount = FirebaseBackend.parseServiceAccount(config.firebaseServiceAccount);
        return new Store({ backend: new FirebaseBackend({ databaseUrl: config.firebaseDatabaseUrl, serviceAccount }), log });
      } catch (err) {
        log.error("[store] Firebase settings are not usable, saving to a local file instead:", err.message);
      }
    }
    return new Store({ backend: new FileBackend(config.dataDir), log });
  }

  get kind() {
    return this.backend.name;
  }

  async load() {
    try {
      this.data = cleanData(await this.backend.read());
      this.ready = true;
      this.lastError = null;
    } catch (err) {
      // Keep working from an empty state, and do not overwrite what is
      // stored until a read has succeeded.
      this.lastError = err.message;
      this.log.error("[store] could not load saved data:", err.message);
    }
    return this.data;
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    const next = cleanData({ ...this.data, [key]: value });
    this.data[key] = next[key];
    this.scheduleSave();
    return this.data[key];
  }

  addHistory(url, title) {
    const history = this.data.history;
    if (history.length && history[0].url === url) {
      history[0].at = Date.now();
      if (title) history[0].title = cleanText(title, 200);
    } else {
      history.unshift({ title: cleanText(title, 200), url: cleanText(url, 2048), at: Date.now() });
      if (history.length > LIMITS.history) history.length = LIMITS.history;
    }
    this.scheduleSave();
  }

  scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, SAVE_DELAY_MS);
    if (this.timer.unref) this.timer.unref();
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.saving = this.saving.then(async () => {
      try {
        if (!this.ready) {
          // Never write over stored data that has not been read yet.
          this.data = mergeData(this.data, cleanData(await this.backend.read()));
          this.ready = true;
        }
        await this.backend.write(this.data);
        this.lastError = null;
      } catch (err) {
        this.lastError = err.message;
        this.log.error("[store] could not save:", err.message);
      }
    });
    return this.saving;
  }
}

module.exports = { Store, FileBackend, FirebaseBackend, cleanData, mergeData, FIREBASE_PATH };
