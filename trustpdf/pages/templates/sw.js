{% autoescape off %}/*
  TrustPDF service worker: makes the site work offline.

  It only ever stores the site's own public files (pages, scripts, styles,
  icons) in the browser's cache. It never sees, stores or sends your PDFs:
  those live in the page's memory only.

  - /static/ files have a content hash in their name, so they are served
    from the cache when present (cache first).
  - Pages are fetched from the network when online, so they are always
    current, and come from the cache when offline or when the connection
    does not answer within a few seconds (network first).
  - A public page that was never stored shows the "offline" page instead of
    the browser's error.
  - Everything else (the statistics beacon, staff pages) is not touched at all:
    those requests never pass through this file's handlers and are never stored.

  The lists below are generated from the site's pages (pages/offline.py).
*/
"use strict";

const STATIC_CACHE = {{ static_cache }};
const PAGE_CACHE = {{ page_cache }};
const STATIC_PREFIX = {{ static_prefix }};
const IMMUTABLE_STATIC = {{ immutable }};   // false in development, where names carry no hash
const PRECACHE = {{ precache }};
// Larger libraries only some tools need (passwords, Unicode text). Stored when first used,
// or all at once when the visitor asks on the offline page or installs the app.
const EXTRAS = {{ extras }};
const PAGES = {{ pages }};
const OFFLINE_PAGE = {{ offline_page }};
const PAGE_TIMEOUT = 4000;  // ms before a stored page is shown on a connection that does not answer
// {{ version }}

// Sections of the public site ("/tools/", "/guides/"): an unknown page there gets the offline page.
const SECTIONS = [...new Set(PAGES.map((p) => p.split("/")[1]).filter((s, i) => s && PAGES[i].split("/").length > 3))]
  .map((s) => "/" + s + "/");

const isCacheable = (response) => response && response.status === 200 && response.type === "basic";
// A stylesheet may ask for "font.woff2?v=1": the stored copy has no query.
const stored = (cache, request) => cache.match(request, { ignoreSearch: true });
const isOwnStatic = (url) => {
  try {
    const parsed = new URL(url, self.location);
    return parsed.origin === self.location.origin && parsed.pathname.startsWith(STATIC_PREFIX);
  } catch (_) { return false; }
};

async function precache() {
  const statics = await caches.open(STATIC_CACHE);
  await Promise.all(PRECACHE.map(async (url) => {
    if (IMMUTABLE_STATIC && (await stored(statics, url))) return; // unchanged since the last version
    // One retry: a single dropped request should not put off offline use until the next visit.
    const response = await fetch(url, { cache: "no-cache" }).catch(() => fetch(url, { cache: "no-cache" }));
    if (isCacheable(response)) await statics.put(url, response);
  }));
  // The header tells the server these are not visits (they are not counted in the statistics).
  const pages = await caches.open(PAGE_CACHE);
  await Promise.all(PAGES.map(async (url) => {
    try {
      const response = await fetch(url, { headers: { "X-TrustPDF-Precache": "1" }, cache: "no-cache" });
      if (isCacheable(response)) await pages.put(url, response);
    } catch (_) { /* offline or blocked: the page is cached on its next visit */ }
  }));
}

async function cleanUp() {
  const statics = await caches.open(STATIC_CACHE);
  const keep = new Set(PRECACHE.map((url) => new URL(url, self.location).href));
  for (const request of await statics.keys()) {
    // Large on-demand libraries (OCR data, qpdf, fonts) live under vendor/ and stay.
    if (!keep.has(request.url) && !request.url.includes(STATIC_PREFIX + "vendor/")) await statics.delete(request);
  }
  const pages = await caches.open(PAGE_CACHE);
  for (const request of await pages.keys()) {
    if (!PAGES.includes(new URL(request.url).pathname)) await pages.delete(request);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(cleanUp().then(() => self.clients.claim()));
});

// Store a list of the site's own static files, reporting progress to the page that asked.
async function save(urls, port) {
  const cache = await caches.open(STATIC_CACHE);
  const total = urls.length;
  let done = 0, failed = 0;
  const report = (finished) => { if (port) port.postMessage({ done, failed, total, finished: !!finished }); };
  const queue = urls.slice();
  const worker = async () => {
    for (let url = queue.shift(); url; url = queue.shift()) {
      try {
        if (!(IMMUTABLE_STATIC && (await stored(cache, url)))) {
          const response = await fetch(url, { cache: "no-cache" });
          if (!isCacheable(response)) throw new Error("status " + response.status);
          await cache.put(url, response);
        }
        done++;
      } catch (_) { failed++; }
      report(false);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  report(true);
}

// { type: "save", group: "extras" } or { type: "save", urls: [...] } from the site's own pages.
self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type !== "save") return;
  const urls = data.group === "extras" ? EXTRAS
    : (Array.isArray(data.urls) ? data.urls.filter((u) => typeof u === "string" && isOwnStatic(u)) : []);
  event.waitUntil(save(urls, event.ports && event.ports[0]));
});

async function staticResponse(request) {
  const cache = await caches.open(STATIC_CACHE);
  if (IMMUTABLE_STATIC) {
    const hit = await stored(cache, request);
    if (hit) return hit;
  }
  try {
    const response = await fetch(request);
    if (isCacheable(response)) cache.put(request, response.clone());
    return response;
  } catch (error) {
    const hit = await stored(cache, request);
    if (hit) return hit;
    throw error;
  }
}

async function offlinePage(error) {
  const hit = await (await caches.open(PAGE_CACHE)).match(OFFLINE_PAGE);
  if (hit) return hit;
  throw error;
}

async function pageResponse(request, path) {
  const cache = await caches.open(PAGE_CACHE);
  const network = fetch(request).then((response) => {
    if (isCacheable(response)) cache.put(path, response.clone());
    return response;
  });
  network.catch(() => {});  // handled below; avoids an "unhandled rejection" when the stored copy wins
  const hit = await cache.match(path);
  try {
    if (!hit) return await network;
    return await Promise.race([
      network,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), PAGE_TIMEOUT)),
    ]);
  } catch (error) {
    return hit || offlinePage(error);
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(STATIC_PREFIX)) {
    if (request.headers.has("range")) return;
    event.respondWith(staticResponse(request));
  } else if (request.mode !== "navigate") {
    return;
  } else if (PAGES.includes(url.pathname)) {
    event.respondWith(pageResponse(request, url.pathname));
  } else if (SECTIONS.some((section) => url.pathname.startsWith(section))) {
    // An old link, or a page added since the last visit: never stored, only passed on.
    event.respondWith(fetch(request).catch(offlinePage));
  }
});
{% endautoescape %}
