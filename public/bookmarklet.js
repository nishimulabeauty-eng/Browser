// Turtle Browser bookmarklet: opens (or closes) Turtle Browser in a panel on
// top of the page you are on. The panel shows the full Turtle Browser app
// from your server; the page underneath is not changed.
(function () {
  var old = document.getElementById("turtle-browser-panel");
  if (old) { old.remove(); return; }

  var script = document.currentScript;
  var home = script && script.src ? new URL(".", script.src).href : "";
  if (!home) { alert("Turtle Browser: could not find the server address."); return; }

  var panel = document.createElement("section");
  panel.id = "turtle-browser-panel";
  panel.style.cssText = "position:fixed;z-index:2147483647;inset:2vh 2vw;background:#101827;border:1px solid #52627a;border-radius:16px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 12px 40px #0009;font:14px -apple-system,BlinkMacSystemFont,sans-serif;color:#fff";

  var bar = document.createElement("div");
  bar.style.cssText = "display:flex;gap:8px;align-items:center;justify-content:space-between;padding:6px 8px 6px 14px;background:#172438";
  var title = document.createElement("b");
  title.textContent = "Turtle Browser";
  var actions = document.createElement("span");
  var open = document.createElement("a");
  open.href = home; open.target = "_blank"; open.rel = "noopener"; open.textContent = "Open in its own tab";
  open.style.cssText = "color:#69d3a2;margin-right:12px;text-decoration:none";
  var close = document.createElement("button");
  close.textContent = "Close"; close.setAttribute("aria-label", "Close Turtle Browser");
  close.style.cssText = "padding:8px 12px;border:0;border-radius:9px;background:#29384d;color:#fff;font:inherit";
  close.onclick = function () { panel.remove(); };
  actions.append(open, close);
  bar.append(title, actions);

  var frame = document.createElement("iframe");
  frame.title = "Turtle Browser";
  frame.src = home;
  frame.allow = "clipboard-read; clipboard-write";
  frame.style.cssText = "border:0;flex:1;width:100%;background:#101827";

  panel.append(bar, frame);
  document.documentElement.appendChild(panel);
})();
