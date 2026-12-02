"use strict";
// Turns whatever was typed into the address bar into a web address:
// either the site itself or a search for those words.

const SEARCH_ENGINES = {
  duckduckgo: { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=%s", safe: "&kp=1" },
  bing: { name: "Bing", url: "https://www.bing.com/search?q=%s", safe: "&adlt=strict" },
  brave: { name: "Brave Search", url: "https://search.brave.com/search?q=%s", safe: "&safesearch=strict" },
  google: { name: "Google", url: "https://www.google.com/search?q=%s", safe: "&safe=active" },
};

const MAX_INPUT = 4000;
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const HOST_LABELS = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/i;

function searchUrl(query, engine, safe) {
  const e = SEARCH_ENGINES[engine] || SEARCH_ENGINES.duckduckgo;
  return e.url.replace("%s", encodeURIComponent(query)) + (safe ? e.safe : "");
}

function parseHttpUrl(text) {
  try {
    const u = new URL(text);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname) return u.href;
  } catch {}
  return null;
}

// "example.com", "example.com/page", "localhost:3000", "192.168.1.5:8080/x"
function looksLikeHost(text) {
  if (/\s/.test(text)) return null;
  const hostPort = text.split(/[/?#]/, 1)[0];
  const m = hostPort.match(/^(\[[0-9a-f:.]+\]|[^:@]+)(?::(\d{1,5}))?$/i);
  if (!m) return null;
  const host = m[1];
  if (host.startsWith("[")) return "http";
  if (IPV4.test(host)) return "http";
  if (/^localhost$/i.test(host)) return "http";
  if (!HOST_LABELS.test(host)) return null;
  const labels = host.split(".");
  const tld = labels[labels.length - 1];
  if (labels.length >= 2 && /^[a-z]{2,24}$/i.test(tld)) return "https";
  return null;
}

/**
 * @returns {string|null} an http(s) URL, or null when there is nothing to open
 */
function resolveInput(raw, options = {}) {
  const text = String(raw === undefined || raw === null ? "" : raw).trim().slice(0, MAX_INPUT);
  if (!text) return null;
  const { engine = "duckduckgo", safe = true } = options;

  if (/^https?:\/\//i.test(text)) {
    return parseHttpUrl(text) || searchUrl(text, engine, safe);
  }
  const scheme = looksLikeHost(text);
  if (scheme) {
    const url = parseHttpUrl(scheme + "://" + text);
    if (url) return url;
  }
  // Anything else (words, questions, or addresses such as file: and
  // javascript: that a remote browser must never open) becomes a search.
  return searchUrl(text, engine, safe);
}

function isHttpUrl(url) {
  return typeof url === "string" && parseHttpUrl(url) !== null;
}

module.exports = { resolveInput, searchUrl, isHttpUrl, SEARCH_ENGINES };
