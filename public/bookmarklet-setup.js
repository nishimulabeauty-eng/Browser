// The setup page for the bookmarklet: shows the code for this server, copies
// it, and lets a freshly made bookmark be tested on this very page.
(() => {
  "use strict";

  // What the bookmark runs: load /bookmarklet.js into the current page.
  //
  // It is written with nothing but letters, dots, brackets, quotes, commas
  // and equals signs. No spaces, braces, arrows or % signs: those are the
  // characters a phone's bookmark editor may re-write when the code is pasted
  // into an address field, which silently breaks it.
  const code =
    "javascript:void((window.__turtleLoader=document.createElement('script')).src='" +
    new URL("bookmarklet.js", document.baseURI).href +
    "',document.documentElement.appendChild(window.__turtleLoader))";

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
    try { sessionStorage.setItem("turtle.setup.copied", "1"); } catch {}
  });

  // A bookmark whose address was never replaced still points at this page, so
  // tapping it just opens this page again. Say so, since that looks exactly
  // like "nothing happened".
  let copiedBefore = false;
  try { copiedBefore = sessionStorage.getItem("turtle.setup.copied") === "1"; } catch {}
  if (copiedBefore) {
    const note = document.getElementById("bookmark-test");
    note.textContent =
      "This page was just opened again. If that happened when you tapped your bookmark, the bookmark still holds this page's address: " +
      "the code was not saved into it. Open the bookmark for editing, clear the address line completely, paste the code and save.";
    note.className = "test-box warn";
  }
})();
