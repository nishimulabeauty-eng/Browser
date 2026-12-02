"use strict";
// Runs after `npm install` / `yarn install`: makes sure the Chromium build
// that Turtle Browser drives has been downloaded.
//
// Puppeteer downloads it during its own install step. Hosts that keep
// node_modules between builds (Render does) skip that step on later builds,
// yet do not keep the downloaded browser, so the server would start without
// one. Running Puppeteer's installer again here is quick when the browser is
// already present and downloads it when it is not.
//
// PUPPETEER_SKIP_DOWNLOAD=1 still skips the download (use CHROMIUM_PATH then).

const path = require("path");
const { spawnSync } = require("child_process");

let installer;
try {
  installer = path.join(path.dirname(require.resolve("puppeteer/package.json")), "install.mjs");
} catch {
  console.warn("Turtle Browser: Puppeteer is not installed yet, so Chromium was not downloaded.");
  process.exit(0);
}

// Started from the project folder so that .puppeteerrc.cjs is found.
const result = spawnSync(process.execPath, [installer], { cwd: path.join(__dirname, ".."), stdio: "inherit" });
process.exit(result.status === null ? 1 : result.status);
