/* Offline mode: registers the service worker (/sw.js) that lets TrustPDF work with no
   connection, shows a small "Offline" note in the menu while there is none, and keeps
   the installed app complete. The service worker caches the site's own public files
   only, never yours; see the comments in sw.js. */
(function () {
  "use strict";
  const script = document.currentScript;
  const supported = "serviceWorker" in navigator && !!(script && script.dataset.sw);

  // Ask the service worker to store some of the site's static files:
  // { group: "extras" } or { urls: [...] }. Resolves with { done, failed, total }.
  function save(what, onProgress) {
    if (!supported) return Promise.reject(new Error("unsupported"));
    return navigator.serviceWorker.ready.then((registration) => new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => {
        if (onProgress) onProgress(event.data);
        if (event.data.finished) resolve(event.data);
      };
      registration.active.postMessage(Object.assign({ type: "save" }, what), [channel.port2]);
    }));
  }

  const isInstalled = () =>
    (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;

  window.TrustPDFOffline = { supported, save, isInstalled };

  function showConnection() {
    const badge = document.getElementById("offlineBadge");
    if (badge) badge.classList.toggle("d-none", navigator.onLine !== false);
  }
  window.addEventListener("online", showConnection);
  window.addEventListener("offline", showConnection);
  document.addEventListener("DOMContentLoaded", showConnection);

  if (!supported) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register(script.dataset.sw, { scope: "/" }).then(() => {
      // The installed app is expected to work anywhere: fetch the larger libraries
      // (password tools, Unicode font) now instead of on first use.
      if (isInstalled() && navigator.onLine !== false) save({ group: "extras" }).catch(() => {});
    }).catch(() => { /* the site works without it */ });
  });
  window.addEventListener("appinstalled", () => {
    if (window.tpTrack) window.tpTrack("App installed");
    save({ group: "extras" }).catch(() => {});
  });
})();
