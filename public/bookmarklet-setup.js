// The setup page for the bookmarklet: shows the code for this server, copies
// it, and lets a freshly made bookmark be tested on this very page.
(() => {
  "use strict";

  // What the bookmark runs: load /bookmarklet.js into the current page, and
  // say so if that page refuses it.
  const program =
    "(function(){var s=document.createElement('script');" +
    "s.src='" + new URL("bookmarklet.js", document.baseURI).href + "';" +
    "s.onerror=function(){alert('Turtle Browser cannot be added to this page. Try it on another website.')};" +
    "document.documentElement.appendChild(s)})()";
  // Written with %-codes for spaces, braces and the like, so the address
  // survives being pasted into a bookmark unchanged.
  const code = "javascript:" + encodeURIComponent(program);

  const box = document.getElementById("code");
  const copied = document.getElementById("copied");
  box.value = code;
  document.getElementById("drag").href = code;

  document.getElementById("copy").addEventListener("click", async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(code);
      ok = true;
    } catch {
      box.focus();
      box.select();
      try { ok = document.execCommand("copy"); } catch {}
    }
    copied.textContent = ok ? "Copied." : "Press and hold the code above to copy it.";
  });
})();
