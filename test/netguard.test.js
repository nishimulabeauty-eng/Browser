"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Guard, isPrivateAddress } = require("../src/netguard");

const quiet = { log() {}, warn() {}, error() {} };
const notFound = () => Promise.reject(Object.assign(new Error("nope"), { code: "ENOTFOUND" }));

function guard(options = {}) {
  return new Guard({
    log: quiet,
    lookup: async (host) => {
      const table = {
        "public.test": [{ address: "93.184.216.34", family: 4 }],
        "sneaky.test": [{ address: "10.0.0.5", family: 4 }],
        "mixed.test": [{ address: "127.0.0.1", family: 4 }, { address: "93.184.216.34", family: 4 }],
        "v6only.test": [{ address: "2606:4700::1111", family: 6 }],
        "metadata.test": [{ address: "169.254.169.254", family: 4 }],
      };
      if (!table[host]) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      return table[host];
    },
    familyResolve: notFound,
    ...options,
  });
}

test("private and special addresses are recognised", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd12::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "not-an-address"]) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "93.184.216.34", "2606:4700::1111"]) {
    assert.equal(isPrivateAddress(a), false, a);
  }
});

test("public hosts pass and report the address that was checked", async () => {
  assert.deepEqual(await guard().check("public.test"), { ok: true, address: "93.184.216.34", family: 4 });
  assert.deepEqual(await guard().check("PUBLIC.test."), { ok: true, address: "93.184.216.34", family: 4 });
  assert.deepEqual(await guard().check("v6only.test"), { ok: true, address: "2606:4700::1111", family: 6 });
  assert.deepEqual(await guard().check("8.8.8.8"), { ok: true, address: "8.8.8.8", family: 4 });
});

test("hosts that point at private addresses are refused", async () => {
  const g = guard();
  for (const host of ["sneaky.test", "metadata.test", "127.0.0.1", "[::1]", "169.254.169.254", "10.0.0.1"]) {
    assert.deepEqual(await g.check(host), { ok: false, reason: "private-network" }, host);
  }
  assert.equal(g.reasonFor("sneaky.test"), "private-network");
  // Only the public address of a mixed answer is ever used.
  assert.deepEqual(await g.check("mixed.test"), { ok: true, address: "93.184.216.34", family: 4 });
});

test("private addresses can be allowed for local use", async () => {
  const g = guard({ allowPrivateNetwork: true });
  assert.deepEqual(await g.check("127.0.0.1"), { ok: true, address: "127.0.0.1", family: 4 });
  assert.deepEqual(await g.check("sneaky.test"), { ok: true, address: "10.0.0.5", family: 4 });
});

test("unknown hosts are reported as not found", async () => {
  assert.deepEqual(await guard().check("missing.test"), { ok: false, reason: "dns" });
  assert.deepEqual(await guard().check(""), { ok: false, reason: "invalid" });
});

test("ad and tracker hosts are blocked, including subdomains", async () => {
  assert.deepEqual(await guard().check("stats.g.doubleclick.net"), { ok: false, reason: "ads" });
  assert.deepEqual(await guard().check("doubleclick.net"), { ok: false, reason: "ads" });
  assert.equal((await guard({ blockAds: false, lookup: async () => [{ address: "93.184.216.34", family: 4 }] }).check("doubleclick.net")).ok, true);
});

test("the family filter blocks hosts it answers 0.0.0.0 for", async () => {
  const g = guard({ familyResolve: async (host) => (host === "bad.test" ? ["0.0.0.0"] : ["93.184.216.34"]) });
  assert.deepEqual(await g.check("bad.test"), { ok: false, reason: "safe-browsing" });
  assert.deepEqual(await g.check("fine.test"), { ok: true, address: "93.184.216.34", family: 4 });
  // Even an answer from the filter is checked for private addresses.
  const tricked = guard({ familyResolve: async () => ["192.168.0.9"] });
  assert.deepEqual(await tricked.check("public.test"), { ok: false, reason: "private-network" });
});

test("the family filter is skipped when switched off or unreachable", async () => {
  let calls = 0;
  const off = guard({ safeBrowsing: false, familyResolve: async () => { calls += 1; return ["0.0.0.0"]; } });
  assert.equal((await off.check("public.test")).ok, true);
  assert.equal(calls, 0);

  const down = guard({ familyResolve: async () => { calls += 1; throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); } });
  for (const host of ["public.test", "v6only.test", "mixed.test"]) assert.equal((await down.check(host)).ok, true);
  assert.equal(calls, 3);
  // After three failures in a row it stops trying for a while.
  assert.equal((await down.check("8.8.4.4")).ok, true);
  down.cache.clear();
  assert.equal((await down.check("public.test")).ok, true);
  assert.equal(calls, 3);
});
