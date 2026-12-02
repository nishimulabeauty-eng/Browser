"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Store, FileBackend, FirebaseBackend, cleanData, mergeData, FIREBASE_PATH } = require("../src/store");

const quiet = { log() {}, warn() {}, error() {} };

test("saved data is cleaned up when read", () => {
  const data = cleanData({
    bookmarks: [{ title: "ok", url: "https://example.com/" }, { title: "bad", url: "javascript:alert(1)" }, null, "x", { url: "http://a.test", title: "t".repeat(500) }],
    history: [{ url: "https://example.com/", title: 5 }],
    tabs: "nope",
    settings: { searchEngine: "bing", picture: "weird", extra: true },
  });
  assert.deepEqual(data.bookmarks.map((b) => b.url), ["https://example.com/", "http://a.test"]);
  assert.equal(data.bookmarks[1].title.length, 200);
  assert.equal(data.history[0].title, "5");
  assert.equal(typeof data.history[0].at, "number");
  assert.deepEqual(data.tabs, []);
  assert.deepEqual(data.settings, { searchEngine: "bing" });
  assert.deepEqual(cleanData(null), { bookmarks: [], history: [], tabs: [], settings: {} });
});

test("the file store saves and loads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turtle-store-"));
  try {
    const first = new Store({ backend: new FileBackend(dir), log: quiet });
    await first.load();
    first.set("bookmarks", [{ title: "Example", url: "https://example.com/" }]);
    first.set("settings", { searchEngine: "brave" });
    first.addHistory("https://example.com/", "");
    first.addHistory("https://example.com/", "Example"); // same page: updates the entry
    first.addHistory("https://example.org/", "Org");
    await first.flush();

    const second = new Store({ backend: new FileBackend(dir), log: quiet });
    await second.load();
    assert.deepEqual(second.get("bookmarks"), [{ title: "Example", url: "https://example.com/" }]);
    assert.deepEqual(second.get("settings"), { searchEngine: "brave" });
    assert.deepEqual(second.get("history").map((h) => [h.url, h.title]), [["https://example.org/", "Org"], ["https://example.com/", "Example"]]);

    fs.writeFileSync(path.join(dir, "turtle-browser.json"), "{ cut off");
    const third = new Store({ backend: new FileBackend(dir), log: quiet });
    await third.load();
    assert.deepEqual(third.get("bookmarks"), []);
    assert.equal(third.ready, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a store that could not be read is never overwritten blindly", async () => {
  let stored = { bookmarks: [{ title: "Old", url: "https://old.test/" }], settings: { searchEngine: "bing" } };
  let failing = true;
  const backend = {
    name: "fake",
    async read() { if (failing) throw new Error("offline"); return stored; },
    async write(data) { if (failing) throw new Error("offline"); stored = JSON.parse(JSON.stringify(data)); },
  };
  const store = new Store({ backend, log: quiet });
  await store.load();
  assert.equal(store.ready, false);
  store.set("bookmarks", [{ title: "New", url: "https://new.test/" }]);
  await store.flush();
  assert.equal(stored.bookmarks[0].title, "Old");

  failing = false;
  await store.flush();
  assert.deepEqual(stored.bookmarks.map((b) => b.title), ["New", "Old"]);
  assert.equal(stored.settings.searchEngine, "bing");
  assert.deepEqual(mergeData(cleanData({ tabs: [] }), cleanData({ tabs: [{ url: "https://t.test/" }] })).tabs.length, 1);
});

test("the Firebase store signs in with the service account and reads/writes the database", async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const account = {
    client_email: "turtle@project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    token_uri: "https://oauth2.googleapis.com/token",
  };
  const calls = [];
  let database = null;
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === account.token_uri) {
      const params = new URLSearchParams(options.body);
      assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const [header, claims, signature] = params.get("assertion").split(".");
      assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "RS256", typ: "JWT" });
      const c = JSON.parse(Buffer.from(claims, "base64url"));
      assert.equal(c.iss, account.client_email);
      assert.equal(c.aud, account.token_uri);
      assert.match(c.scope, /firebase\.database/);
      assert.match(c.scope, /userinfo\.email/);
      assert.equal(c.exp - c.iat, 3600);
      const valid = crypto.createVerify("RSA-SHA256").update(header + "." + claims).verify(publicKey, signature, "base64url");
      assert.equal(valid, true, "JWT signature must verify with the account's public key");
      return { ok: true, status: 200, json: async () => ({ access_token: "token-123", expires_in: 3600 }) };
    }
    assert.equal(url, `https://demo-default-rtdb.firebaseio.com/${FIREBASE_PATH}.json`);
    assert.equal(options.headers.authorization, "Bearer token-123");
    if (options.method === "PUT") database = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => database };
  };

  const backend = new FirebaseBackend({ databaseUrl: "https://demo-default-rtdb.firebaseio.com/", serviceAccount: account, fetchImpl: fakeFetch });
  const store = new Store({ backend, log: quiet });
  await store.load(); // empty database answers null
  assert.equal(store.ready, true);
  store.set("bookmarks", [{ title: "Example", url: "https://example.com/" }]);
  await store.flush();
  assert.deepEqual(database.bookmarks, [{ title: "Example", url: "https://example.com/" }]);
  // One sign-in is reused for both requests.
  assert.equal(calls.filter((c) => c.url === account.token_uri).length, 1);

  const again = new Store({ backend, log: quiet });
  await again.load();
  assert.deepEqual(again.get("bookmarks"), [{ title: "Example", url: "https://example.com/" }]);
});

test("unusable Firebase settings fall back to the file store", () => {
  const store = Store.create({ firebaseDatabaseUrl: "https://x.firebaseio.com", firebaseServiceAccount: "{not json", dataDir: os.tmpdir() }, quiet);
  assert.equal(store.kind, "file");
  assert.equal(Store.create({ firebaseDatabaseUrl: "", firebaseServiceAccount: "", dataDir: os.tmpdir() }, quiet).kind, "file");
  assert.throws(() => FirebaseBackend.parseServiceAccount('{"client_email":"a"}'));
});
