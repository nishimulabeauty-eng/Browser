"use strict";
// Builds /bookmarklet.js: Turtle Browser as one script that a bookmarklet
// adds to whatever page is open.
//
// Unlike a frame showing Turtle Browser's own page, the interface is drawn
// straight into the current page. It is the same code as the normal page
// (public/app.js, app.css and the markup from index.html), wrapped so that it
// lives inside a closed shadow root: the page's styles cannot restyle it and
// its styles cannot leak out. It talks to this server over a WebSocket, which
// is only accepted from other sites when an access code is set (see server.js).

const fs = require("fs");
const path = require("path");

// Runs first, in the page the bookmarklet was tapped on. It leaves the
// variable TURTLE_EMBED for the app code that follows it in the same function.
const HEAD = `/* Turtle Browser bookmarklet. Tap once to open, again to close. */
(function () {
  "use strict";
  var KEY = "__turtleBrowserPanel";
  if (window[KEY]) { window[KEY].close(); return; }

  var script = document.currentScript;
  var base = script && script.src ? new URL(".", script.src).href : "";
  if (!base) { alert("Turtle Browser: could not find the server address."); return; }
  // Tapped on Turtle Browser's own page: nothing to add, but a handy way to
  // check that the bookmark was saved correctly.
  if (location.origin === new URL(base).origin) {
    var note = document.getElementById("bookmark-test");
    if (note) {
      note.textContent = "Your bookmark works. Now open any other website and tap it there.";
      note.className = "test-box ok";
      note.scrollIntoView({ block: "center" });
    } else {
      alert("Your Turtle Browser bookmark works. Now open any other website and tap it there.");
    }
    return;
  }

  var host = document.createElement("div");
  var set = function (name, value) { host.style.setProperty(name, value, "important"); };
  set("all", "initial");
  set("position", "fixed");
  set("z-index", "2147483647");
  set("display", "block");
  set("overflow", "hidden");
  set("border-radius", "14px");
  set("box-shadow", "0 12px 44px rgba(0, 0, 0, 0.55)");
  // Makes this box the frame of reference for everything positioned inside it.
  set("transform", "translateZ(0)");
  set("--vv-height", "100%");
  set("--vv-top", "0px");

  var shadow;
  try {
    shadow = host.attachShadow({ mode: "closed" });
    var css = __CSS__;
    try {
      // Not affected by a page that forbids inline <style> elements.
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
    } catch (e) {
      var style = document.createElement("style");
      style.textContent = css;
      shadow.appendChild(style);
    }
    var template = document.createElement("template");
    template.innerHTML = __HTML__;
    shadow.appendChild(template.content);
  } catch (e) {
    alert("Turtle Browser cannot be added to this page. Try the bookmarklet on another page.");
    return;
  }

  // Fills the visible part of the screen, staying above an on-screen keyboard.
  function place() {
    var vv = window.visualViewport;
    var width = vv ? vv.width : window.innerWidth;
    var height = vv ? vv.height : window.innerHeight;
    var gap = Math.max(6, Math.min(16, Math.round(width * 0.015)));
    set("top", (vv ? vv.offsetTop : 0) + gap + "px");
    set("left", (vv ? vv.offsetLeft : 0) + gap + "px");
    set("width", Math.max(200, width - 2 * gap) + "px");
    set("height", Math.max(200, height - 2 * gap) + "px");
  }

  var cleanup = [];
  function close() {
    cleanup.forEach(function (fn) { try { fn(); } catch (e) {} });
    host.remove();
    delete window[KEY];
  }
  window[KEY] = { close: close };

  var TURTLE_EMBED = { root: shadow, host: host, base: base, place: place, close: close, onClose: function (fn) { cleanup.push(fn); } };
  place();
  document.documentElement.appendChild(host);

`;

const TAIL = `
})();
`;

function buildBookmarklet(publicDir = path.join(__dirname, "..", "public")) {
  const read = (name) => fs.readFileSync(path.join(publicDir, name), "utf8");
  const page = read("index.html");
  const start = page.indexOf("<body>");
  const end = page.indexOf('<script src="app.js">');
  if (start === -1 || end === -1) throw new Error("index.html does not have the expected <body> ... <script src=\"app.js\"> layout");
  // .turtle-root plays the part of <body> for the styles (see app.css).
  const markup = '<div class="turtle-root">' + page.slice(start + "<body>".length, end) + "</div>";
  return (
    HEAD.replace("__CSS__", () => JSON.stringify(read("app.css"))).replace("__HTML__", () => JSON.stringify(markup)) +
    read("app.js") +
    TAIL
  );
}

module.exports = { buildBookmarklet };
