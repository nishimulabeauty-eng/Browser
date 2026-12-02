"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { FONTS, wantedFonts, filesFromTar, verify, tarballUrl } = require("../scripts/install-fonts");

// Builds a minimal tar archive in memory.
function tar(entries) {
  const blocks = [];
  for (const { name, data, prefix = "" } of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("0", 156);
    header.write("ustar", 257);
    header.write(prefix, 345, 155);
    const body = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(body);
    blocks.push(header, body);
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

test("only the regular-weight font file is taken from a package", () => {
  const archive = tar([
    { name: "package/package.json", data: Buffer.from("{}") },
    { name: "package/400Regular/NotoSansSC_400Regular.ttf", data: Buffer.from("regular font bytes".repeat(100)) },
    { name: "package/700Bold/NotoSansSC_700Bold.ttf", data: Buffer.from("bold") },
    { name: "NotoSansSC_400Regular.ttf", prefix: "package/400Regular", data: Buffer.from("long path form") },
    { name: "package/400Regular/index.js", data: Buffer.from("js") },
  ]);
  const files = filesFromTar(archive, /^package\/400Regular\/[^/]+\.(ttf|otf)$/i);
  assert.deepEqual(files.map((f) => f.name), ["NotoSansSC_400Regular.ttf", "NotoSansSC_400Regular.ttf"]);
  assert.equal(files[0].data.toString(), "regular font bytes".repeat(100));
  assert.equal(files[1].data.toString(), "long path form");
  assert.deepEqual(filesFromTar(Buffer.alloc(1024), /./), []);
});

test("a download that does not match its checksum is rejected", () => {
  const data = Buffer.from("font package");
  const good = "sha512-" + crypto.createHash("sha512").update(data).digest("base64");
  assert.doesNotThrow(() => verify(data, good));
  assert.throws(() => verify(Buffer.from("tampered"), good), /checksum/);
});

test("fonts are only downloaded where they are needed", () => {
  assert.deepEqual(wantedFonts({ TURTLE_FONTS: "skip" }, "linux"), []);
  assert.deepEqual(wantedFonts({}, "darwin"), []);
  assert.deepEqual(wantedFonts({}, "win32"), []);
  assert.equal(wantedFonts({ TURTLE_FONTS: "all" }, "darwin").length, FONTS.length);
  // On Linux the answer depends on which fonts the machine already has.
  assert.ok(wantedFonts({}, "linux").length <= FONTS.length);
});

test("every font is pinned to an exact version and checksum", () => {
  for (const font of FONTS) {
    assert.match(font.version, /^\d+\.\d+\.\d+$/, font.pkg);
    assert.match(font.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, font.pkg);
    assert.match(tarballUrl(font), /^https:\/\/registry\.npmjs\.org\/@expo-google-fonts\/[a-z-]+\/-\/[a-z-]+-\d+\.\d+\.\d+\.tgz$/);
  }
});
