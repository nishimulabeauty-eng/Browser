"use strict";
// Runs after `npm install` / `yarn install`.
//
// Pages are drawn on the server, so the server needs fonts for every language
// it should display. Bare Linux servers (Render's included) usually have Latin
// fonts only, and Chinese, Japanese, Korean, emoji and other scripts show up
// as empty boxes. This script downloads open-licensed Noto fonts for the
// scripts that are missing and puts them in .cache/fonts, where the browser
// engine picks them up.
//
// Windows, macOS and Linux desktops already have these fonts, so nothing is
// downloaded there. To override:
//   TURTLE_FONTS=skip   never download
//   TURTLE_FONTS=all    always download everything
//
// A failed download never fails the install; the page just keeps its boxes.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");

const FONT_DIR = path.join(__dirname, "..", ".cache", "fonts");
const REGISTRY = "https://registry.npmjs.org";

// Each entry is one npm package (the Google Fonts files republished by Expo,
// licensed OFL-1.1), pinned to an exact version and checksum. `check` is the
// fontconfig question that tells whether the server already has such a font.
const FONTS = [
  { script: "Chinese (simplified)", check: ":lang=zh-cn", pkg: "@expo-google-fonts/noto-sans-sc", version: "0.4.4", integrity: "sha512-LF4+p6xdtgUArufW0K+l9/FeDiXrW8FcEkEbOPIUC5ZnPupeFVA6yY9qCZ0sBrdAeLdlusDhv0R7q2x3onXo3w==" },
  { script: "Chinese (traditional)", check: ":lang=zh-tw", pkg: "@expo-google-fonts/noto-sans-tc", version: "0.4.4", integrity: "sha512-mTYARqbwmV05CyyMFEpPtRz2QdtBZCIL3AgT1nzE2QyB2uhA7KdBBzr49ON41aIP+1xnJ6z8AtWYICk4DjygAQ==" },
  { script: "Japanese", check: ":lang=ja", pkg: "@expo-google-fonts/noto-sans-jp", version: "0.4.4", integrity: "sha512-1vl2U7uYG5JAXGERZaLMXtfOSgyOU4Qhq30OOPrbAHjOu8AW9Pral/qN9Anta9fjd6eVRTijiNqcgy2TowzrDA==" },
  { script: "Korean", check: ":lang=ko", pkg: "@expo-google-fonts/noto-sans-kr", version: "0.4.4", integrity: "sha512-zePBzeh74ja/0Jiw3T/9+V6Ie3+eONlIl5o1dQQYsOCmfXjJttMz0rGv1oB2AWlzX/TPiL7J3IP3M9Ga7CBvWA==" },
  { script: "emoji", check: ":color=true", pkg: "@expo-google-fonts/noto-color-emoji", version: "0.4.8", integrity: "sha512-4hKX1ZYEfsq2a5VjNJ/4CMlpkBbS7CDiIGBuyMDWhCJeXNof6IF79eFEuyHo+K11gHcsRkRaPz5Eac29R6H9wQ==" },
  { script: "Arabic", check: ":lang=ar", pkg: "@expo-google-fonts/noto-sans-arabic", version: "0.4.3", integrity: "sha512-YvtxyuegxPegu2g5urXJ+gQxRp8i798nQswTmEjwXOWR/fqy0Gvey6h5IoNRBrc43SxRxPezqCiR9ivpfPAXSg==" },
  { script: "Hebrew", check: ":lang=he", pkg: "@expo-google-fonts/noto-sans-hebrew", version: "0.4.1", integrity: "sha512-NR3vP6GT/hSINLrk4JHJBQnuzh/C1mlMrphNlI2dQaO53a3oTjSRoG4JyYb1B6bHadjsGh0wPZbT4kMJBKjT/w==" },
  { script: "Thai", check: ":lang=th", pkg: "@expo-google-fonts/noto-sans-thai", version: "0.4.2", integrity: "sha512-PGBBBDGfJJ/5y2hNweLBZWD4YmVT4uOO4chsOPXyl0TktaBJamDKVKv/WbGiDTeBGdkegLiytsWo+lhnkHP5qA==" },
  { script: "Hindi", check: ":lang=hi", pkg: "@expo-google-fonts/noto-sans-devanagari", version: "0.4.2", integrity: "sha512-tYN501LDwk9bVc4HlHjAG2l2du08rvjexMdf3bO6u4idUk4mI1QxdnCaOfBq+U27RHM33CR5PmYfXcgEHXrovg==" },
];

// Only the regular weight is kept: it is the bulk of what pages use, and the
// browser thickens it itself where a page asks for bold.
const WANTED_FILE = /^package\/400Regular\/[^/]+\.(ttf|otf)$/i;

function serverHasFont(check) {
  try {
    const out = execFileSync("fc-list", [check, "family"], { timeout: 10000, stdio: ["ignore", "pipe", "ignore"] });
    return out.toString().trim().length > 0;
  } catch {
    return false; // no fontconfig tools, so assume nothing is installed
  }
}

function wantedFonts(env = process.env, platform = process.platform) {
  const mode = String(env.TURTLE_FONTS || "auto").toLowerCase();
  if (mode === "skip" || mode === "off") return [];
  if (mode === "all") return FONTS;
  if (platform !== "linux") return [];
  return FONTS.filter((font) => !serverHasFont(font.check));
}

function tarballUrl(font) {
  const name = font.pkg.split("/").pop();
  return `${REGISTRY}/${font.pkg}/-/${name}-${font.version}.tgz`;
}

function verify(buffer, integrity) {
  const [algorithm, expected] = [integrity.slice(0, integrity.indexOf("-")), integrity.slice(integrity.indexOf("-") + 1)];
  const actual = crypto.createHash(algorithm).update(buffer).digest("base64");
  if (actual !== expected) throw new Error("checksum does not match");
}

/** Reads a .tar and returns the files whose path matches `wanted`. */
function filesFromTar(tar, wanted) {
  const found = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (start, length) => {
      const field = header.subarray(start, start + length);
      const end = field.indexOf(0);
      return field.subarray(0, end === -1 ? length : end).toString("utf8");
    };
    const prefix = text(345, 155);
    const name = (prefix ? prefix + "/" : "") + text(0, 100);
    const size = parseInt(text(124, 12).trim() || "0", 8);
    const type = text(156, 1);
    const body = offset + 512;
    if ((type === "0" || type === "") && wanted.test(name)) {
      found.push({ name: path.basename(name), data: tar.subarray(body, body + size) });
    }
    offset = body + Math.ceil(size / 512) * 512;
  }
  return found;
}

async function install(font, dir = FONT_DIR) {
  const response = await fetch(tarballUrl(font), { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error("download failed (HTTP " + response.status + ")");
  const archive = Buffer.from(await response.arrayBuffer());
  verify(archive, font.integrity);
  const files = filesFromTar(zlib.gunzipSync(archive), WANTED_FILE);
  if (files.length === 0) throw new Error("no font file found in the package");
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(dir, file.name), file.data);
  return files.map((file) => file.name);
}

async function main() {
  const fonts = wantedFonts();
  if (fonts.length === 0) return;
  console.log(`Turtle Browser: this server has no fonts for ${fonts.map((f) => f.script).join(", ")}. Downloading them...`);
  for (const font of fonts) {
    try {
      const names = await install(font);
      console.log(`  ${font.script}: ${names.join(", ")}`);
    } catch (err) {
      console.warn(`  ${font.script}: skipped (${err.message}). Text in that script will show as boxes.`);
    }
  }
}

if (require.main === module) {
  main().catch((err) => console.warn("Turtle Browser: font setup skipped:", err.message));
}

module.exports = { FONTS, FONT_DIR, wantedFonts, filesFromTar, verify, tarballUrl, install };
