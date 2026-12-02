"use strict";
// Decides which hosts the cloud browser may connect to.
//
// Every connection Chromium makes goes through the local proxy in
// egress-proxy.js, which asks this module first. That keeps a web page from
// using the server to reach the server's own private network, and gives one
// place for the optional family filter and ad blocking.

const dns = require("dns");
const net = require("net");

// Addresses that are not on the public internet.
const PRIVATE = new net.BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
]) PRIVATE.addSubnet(prefix, bits, "ipv4");
for (const [prefix, bits] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
]) PRIVATE.addSubnet(prefix, bits, "ipv6");

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return PRIVATE.check(address, "ipv4");
  if (family === 6) {
    // IPv4 written inside IPv6 (::ffff:10.0.0.1) is judged as that IPv4.
    const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) return PRIVATE.check(mapped[1], "ipv4");
    const hex = address.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hex) {
      const a = parseInt(hex[1], 16);
      const b = parseInt(hex[2], 16);
      return PRIVATE.check(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`, "ipv4");
    }
    return PRIVATE.check(address, "ipv6");
  }
  return true; // not an address at all
}

// A short list of the busiest ad and tracking hosts. Blocking them saves a
// lot of CPU and memory on small servers. Matches the host and subdomains.
const AD_HOSTS = [
  "doubleclick.net", "googlesyndication.com", "googleadservices.com", "google-analytics.com",
  "googletagmanager.com", "googletagservices.com", "adservice.google.com", "adnxs.com",
  "adsrvr.org", "amazon-adsystem.com", "criteo.com", "criteo.net", "taboola.com",
  "outbrain.com", "rubiconproject.com", "pubmatic.com", "openx.net", "casalemedia.com",
  "scorecardresearch.com", "quantserve.com", "moatads.com", "adsafeprotected.com",
  "3lift.com", "smartadserver.com", "bidswitch.net", "sharethrough.com", "teads.tv",
  "yieldmo.com", "media.net", "zedo.com", "popads.net", "propellerads.com",
  "hotjar.com", "mixpanel.com", "segment.io", "fullstory.com", "mouseflow.com",
  "ads-twitter.com", "analytics.tiktok.com", "bat.bing.com",
];

// Cloudflare's "1.1.1.1 for Families" resolvers answer 0.0.0.0 for known
// malware and adult sites.
const FAMILY_DNS = ["1.1.1.3", "1.0.0.3"];
const BLOCKED_ANSWERS = new Set(["0.0.0.0", "::"]);

const DNS_TTL_MS = 60000;
const DNS_CACHE_MAX = 800;
const REASON_TTL_MS = 30000;

function normalizeHost(host) {
  let h = String(host || "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

class Guard {
  constructor({ safeBrowsing = true, blockAds = true, allowPrivateNetwork = false, log = console, lookup, familyResolve } = {}) {
    this.safeBrowsing = safeBrowsing;
    this.blockAds = blockAds;
    this.allowPrivateNetwork = allowPrivateNetwork;
    this.log = log;
    this.cache = new Map();
    this.reasons = new Map();
    this.familyFailures = 0;
    this.familyPausedUntil = 0;

    this.lookup = lookup || ((host) => dns.promises.lookup(host, { all: true, order: "ipv4first" }));
    if (familyResolve) {
      this.familyResolve = familyResolve;
    } else {
      const resolver = new dns.promises.Resolver({ timeout: 1500, tries: 1 });
      resolver.setServers(FAMILY_DNS);
      this.familyResolve = (host) => resolver.resolve4(host);
    }
  }

  isAdHost(host) {
    return AD_HOSTS.some((ad) => host === ad || host.endsWith("." + ad));
  }

  /** Why a host was refused in the last few seconds, for the error page. */
  reasonFor(host) {
    const entry = this.reasons.get(normalizeHost(host));
    if (!entry || Date.now() - entry.at > REASON_TTL_MS) return null;
    return entry.reason;
  }

  refuse(host, reason) {
    if (this.reasons.size > 2000) this.reasons.clear();
    this.reasons.set(host, { reason, at: Date.now() });
    return { ok: false, reason };
  }

  async familyLookup(host) {
    if (Date.now() < this.familyPausedUntil) return null;
    try {
      const answers = await this.familyResolve(host);
      this.familyFailures = 0;
      return answers;
    } catch (err) {
      // "No such name" and "no IPv4 address" are real answers, not outages.
      if (err && (err.code === "ENOTFOUND" || err.code === "ENODATA")) {
        this.familyFailures = 0;
        return null;
      }
      this.familyFailures += 1;
      if (this.familyFailures >= 3) {
        this.familyFailures = 0;
        this.familyPausedUntil = Date.now() + 5 * 60000;
        this.log.warn("[guard] family filter DNS is unreachable; filtering paused for 5 minutes");
      }
      return null;
    }
  }

  async resolve(host) {
    const cached = this.cache.get(host);
    if (cached && Date.now() - cached.at < DNS_TTL_MS) return cached.result;

    let result;
    const family = this.safeBrowsing ? await this.familyLookup(host) : null;
    if (family && family.some((a) => BLOCKED_ANSWERS.has(a))) {
      result = { blocked: "safe-browsing" };
    } else if (family && family.length) {
      result = { addresses: family.map((address) => ({ address, family: 4 })) };
    } else {
      try {
        const found = await this.lookup(host);
        result = { addresses: found.map((a) => ({ address: a.address, family: a.family })) };
      } catch {
        result = { blocked: "dns" };
      }
    }

    if (this.cache.size >= DNS_CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(host, { at: Date.now(), result });
    return result;
  }

  /**
   * @returns {Promise<{ok:true,address:string,family:number}|{ok:false,reason:string}>}
   *   reason is one of: invalid, ads, safe-browsing, dns, private-network
   */
  async check(rawHost) {
    const host = normalizeHost(rawHost);
    if (!host || host.length > 253) return this.refuse(host, "invalid");

    let candidates;
    const literal = net.isIP(host);
    if (literal) {
      candidates = [{ address: host, family: literal }];
    } else {
      if (this.blockAds && this.isAdHost(host)) return this.refuse(host, "ads");
      const resolved = await this.resolve(host);
      if (resolved.blocked) return this.refuse(host, resolved.blocked);
      candidates = resolved.addresses;
    }
    if (!candidates || candidates.length === 0) return this.refuse(host, "dns");

    // The address that was checked is the address that gets connected to,
    // so a host cannot pass the check and then point somewhere private.
    const usable = this.allowPrivateNetwork ? candidates : candidates.filter((c) => !isPrivateAddress(c.address));
    if (usable.length === 0) return this.refuse(host, "private-network");
    const pick = usable.find((c) => c.family === 4) || usable[0];
    return { ok: true, address: pick.address, family: pick.family };
  }

  /** Logs once at startup whether the family filter can be reached. */
  async selfTest() {
    if (!this.safeBrowsing) return "off";
    try {
      await this.familyResolve("example.com");
      return "on";
    } catch (err) {
      // Do not slow every page down waiting for a filter that is not there.
      this.familyPausedUntil = Date.now() + 5 * 60000;
      return "unreachable from this server (" + ((err && err.code) || "error") + "), so nothing is being filtered";
    }
  }
}

module.exports = { Guard, isPrivateAddress, normalizeHost, AD_HOSTS };
