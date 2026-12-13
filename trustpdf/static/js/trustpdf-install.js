/* The /offline/ page: shows what this browser has stored for offline use, offers the
   install button where the browser supports one, and stores the optional larger files
   (password and font libraries, OCR engine and languages) when asked.
   Everything it touches is the site's own public files; see sw.js. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const data = JSON.parse($("offlineData").textContent);
  const offline = window.TrustPDFOffline || { supported: false };
  const show = (el, on) => { if (el) el.classList.toggle("d-none", !on); };

  // The service worker serves this page in place of a public page it has no copy of.
  const ownPath = document.body.dataset.offlinePath || "/offline/";
  show($("notSavedNotice"), location.pathname !== ownPath);

  // ---- What is stored ---------------------------------------------------

  async function missing(cacheName, urls) {
    const cache = await caches.open(cacheName);
    const hits = await Promise.all(urls.map((url) => cache.match(url, { ignoreSearch: true })));
    return urls.filter((_, i) => !hits[i]);
  }

  function simdSupported() {
    try {
      return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
    } catch (_) { return false; }
  }
  const ocrCore = data.ocr.cores[simdSupported() ? "simd" : "plain"] || data.ocr.cores.plain || data.ocr.cores.simd;
  const ocrEngine = data.ocr.engine.map((f) => f.url).concat(ocrCore ? [ocrCore.url] : []);

  function setStatus(state, text) {
    const box = $("offlineStatus");
    box.dataset.state = state;
    $("offlineStatusText").textContent = text;
  }

  async function refresh() {
    if (!offline.supported || !("caches" in window)) {
      setStatus("unsupported", "This browser window cannot keep the site for offline use (private windows and some older browsers can't). The tools still run on your device while the page is open.");
      show($("offlineOptions"), false);
      return;
    }
    const [core, pages, extras, engine] = await Promise.all([
      missing(data.staticCache, data.core), missing(data.pageCache, data.pages),
      missing(data.staticCache, data.extras), missing(data.staticCache, ocrEngine),
    ]);
    if (core.length || pages.length) {
      const total = data.core.length + data.pages.length;
      setStatus("working", `Saving the site on this device… ${total - core.length - pages.length} of ${total} files`);
    } else {
      setStatus("ready", extras.length
        ? "Ready. The tools on this device now work with no internet connection."
        : "Ready. Every tool on this device now works with no internet connection.");
    }
    show($("extrasSaved"), !extras.length);
    if (!extras.length) $("extrasNote").textContent = "";
    show($("extrasBtn"), !!extras.length);
    const languages = await missing(data.staticCache, data.ocr.languages.map((l) => l.url));
    let savedLanguages = 0;
    data.ocr.languages.forEach((lang) => {
      const box = $("ocrLang-" + lang.code);
      if (!box) return;
      const saved = !engine.length && !languages.includes(lang.url);
      if (saved) { box.checked = true; box.disabled = true; savedLanguages++; }
      show($("ocrSaved-" + lang.code), saved);
    });
    show($("ocrSavedNote"), savedLanguages > 0);
    return !(core.length || pages.length);
  }

  // The first visit stores the site in the background: keep the status current until it is done.
  let polls = 0;
  async function poll() {
    const ready = await refresh().catch(() => true);
    if (!ready && ++polls < 60 && offline.supported) setTimeout(poll, 1500);
  }
  poll();

  // ---- Optional downloads -----------------------------------------------

  function keepStorage() {
    // Ask the browser not to clear the stored site when the device runs low on space.
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  async function download(button, note, what) {
    if (navigator.onLine === false) { note.textContent = "You are offline. Connect once to download this."; return; }
    button.disabled = true;
    keepStorage();
    try {
      const result = await offline.save(what, (p) => { note.textContent = `Downloading… ${p.done} of ${p.total}`; });
      note.textContent = result.failed
        ? "Some files could not be downloaded. Check your connection and try again."
        : "Saved on this device.";
    } catch (_) {
      note.textContent = "This browser cannot store files for offline use.";
    }
    button.disabled = false;
    refresh();
  }

  const extrasBtn = $("extrasBtn");
  if (extrasBtn) extrasBtn.addEventListener("click", () => download(extrasBtn, $("extrasNote"), { group: "extras" }));

  const ocrBtn = $("ocrBtn");
  if (ocrBtn) ocrBtn.addEventListener("click", () => {
    const chosen = data.ocr.languages.filter((l) => { const box = $("ocrLang-" + l.code); return box && box.checked && !box.disabled; });
    if (!chosen.length) { $("ocrNote").textContent = "Choose at least one language."; return; }
    download(ocrBtn, $("ocrNote"), { urls: ocrEngine.concat(chosen.map((l) => l.url)) });
  });

  // ---- Install ------------------------------------------------------------

  let installPrompt = null;
  const installBtn = $("installBtn");
  function showInstall() {
    const installed = offline.isInstalled && offline.isInstalled();
    show($("installedNote"), installed);
    show(installBtn, !installed && !!installPrompt);
    show($("installHint"), !installed && !installPrompt);
  }
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();  // the button below opens the browser's own install dialog instead
    installPrompt = event;
    showInstall();
  });
  window.addEventListener("appinstalled", () => { installPrompt = null; show($("installedNote"), true); show(installBtn, false); show($("installHint"), false); });
  if (installBtn) installBtn.addEventListener("click", async () => {
    if (!installPrompt) return;
    const prompt = installPrompt;
    installPrompt = null;
    prompt.prompt();
    try { await prompt.userChoice; } catch (_) { /* dismissed */ }
    showInstall();
  });
  showInstall();

  // Open the instructions for the device in hand.
  const ua = navigator.userAgent;
  const platform = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "ios"
    : /Android/.test(ua) ? "android"
    : /Firefox\//.test(ua) ? "firefox"
    : /Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\//.test(ua) ? "safari"
    : "desktop";
  const mine = document.querySelector(`[data-install-for="${platform}"]`);
  if (mine) mine.open = true;
})();
