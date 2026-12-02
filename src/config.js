"use strict";
// All settings come from environment variables so the same code runs on a
// laptop and on a cloud host. See README.md for the full list.

const fs = require("fs");
const os = require("os");
const path = require("path");

function flag(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function int(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Memory this process is allowed to use: the container limit when there is
// one (cloud hosts), otherwise the machine's RAM.
function memoryLimitMB() {
  const total = os.totalmem();
  let limit = total;
  if (typeof process.constrainedMemory === "function") {
    const constrained = process.constrainedMemory();
    if (constrained > 0 && constrained < total) limit = constrained;
  }
  return Math.round(limit / 1048576);
}

// Memory in use that the kernel cannot simply drop (what an out-of-memory
// killer looks at). Returns null where the container does not expose it.
function workingSetMB() {
  const read = (file) => fs.readFileSync(file, "utf8");
  const statValue = (text, key) => {
    const m = text.match(new RegExp("^" + key + " (\\d+)$", "m"));
    return m ? Number(m[1]) : 0;
  };
  try {
    const current = Number(read("/sys/fs/cgroup/memory.current").trim());
    const inactive = statValue(read("/sys/fs/cgroup/memory.stat"), "inactive_file");
    if (Number.isFinite(current)) return Math.round((current - inactive) / 1048576);
  } catch {}
  try {
    const current = Number(read("/sys/fs/cgroup/memory/memory.usage_in_bytes").trim());
    const inactive = statValue(read("/sys/fs/cgroup/memory/memory.stat"), "total_inactive_file");
    if (Number.isFinite(current)) return Math.round((current - inactive) / 1048576);
  } catch {}
  return null;
}

function load(env = process.env) {
  const memoryMB = memoryLimitMB();
  const lowPower = flag(env.LOW_POWER, memoryMB <= 1100);
  const accessCode = (env.ACCESS_CODE || "").trim();
  const onCloudHost = Boolean(env.RENDER || env.RENDER_SERVICE_ID);

  return {
    version: require("../package.json").version,
    port: int(env.PORT, 3000, 0, 65535),
    // Without an access code the browser only listens on this computer.
    host: env.HOST || (accessCode || onCloudHost ? "0.0.0.0" : "127.0.0.1"),
    accessCode,
    onCloudHost,
    trustProxy: flag(env.TRUST_PROXY, onCloudHost),

    memoryMB,
    lowPower,
    maxTabs: int(env.MAX_TABS, lowPower ? 6 : 12, 1, 50),
    maxLiveTabs: int(env.MAX_LIVE_TABS, lowPower ? 2 : 6, 1, 50),
    idleShutdownMs: int(env.IDLE_SHUTDOWN_MINUTES, lowPower ? 3 : 20, 1, 1440) * 60000,
    jpegQuality: int(env.STREAM_QUALITY, lowPower ? 60 : 75, 20, 95),
    maxScale: int(env.STREAM_MAX_SCALE, lowPower ? 1 : 2, 1, 3),

    safeBrowsing: flag(env.SAFE_BROWSING, true),
    blockAds: flag(env.BLOCK_ADS, true),
    allowPrivateNetwork: flag(env.ALLOW_PRIVATE_NETWORK, false),
    defaultSearch: (env.SEARCH_ENGINE || "duckduckgo").toLowerCase(),

    chromiumPath: env.CHROMIUM_PATH || env.PUPPETEER_EXECUTABLE_PATH || "",
    chromiumSandbox: (env.CHROMIUM_SANDBOX || "auto").toLowerCase(),
    // Start Chromium as soon as the server starts instead of on first use.
    prewarm: flag(env.PREWARM, true),
    chromiumArgs: (env.CHROMIUM_ARGS || "").split(/\s+/).filter((arg) => arg.startsWith("--")),

    dataDir: env.DATA_DIR || path.join(__dirname, "..", "data"),
    firebaseDatabaseUrl: (env.FIREBASE_DATABASE_URL || "").trim().replace(/\/+$/, ""),
    firebaseServiceAccount: (env.FIREBASE_SERVICE_ACCOUNT || "").trim(),
  };
}

module.exports = { load, flag, int, memoryLimitMB, workingSetMB };
