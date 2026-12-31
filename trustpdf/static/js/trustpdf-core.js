/*
  TrustPDF core: shared behaviour for every tool page.

  Everything here runs in the browser. No file is ever sent anywhere; the
  Content-Security-Policy sent by the server lets scripts talk to this site only.

  Exposes a single global, `TrustPDF`, with:
    - messages        inline status / error messages
    - busy / idle     progress indicator and button state
    - parsePageRanges "1-3,5,8-10" -> [1,2,3,5,8,9,10], bounded by page count
    - makeFilename    output filename based on the original name
    - loadPdf         PDF-Lib loader with friendly error messages
    - FileHandler     drop zone + file input + optional sortable list
    - download        blob download manager
    - initTool        wires a tool's process / download / start-again buttons
*/
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  // URLs of files that are loaded on demand, from data-* attributes of this <script> tag.
  const ASSETS = (document.currentScript && document.currentScript.dataset) || {};

  /* ----------------------------------------------------------------- */
  /*  Messages                                                          */
  /* ----------------------------------------------------------------- */

  const messages = {
    show(type, text) {
      const box = $("toolMessage");
      if (!box) {
        window.alert(text);
        return;
      }
      const alert = document.createElement("div");
      alert.className = `alert alert-${type} mb-0`;
      alert.setAttribute("role", type === "danger" ? "alert" : "status");
      alert.textContent = text;
      box.replaceChildren(alert);
      alert.scrollIntoView({ block: "nearest", behavior: "smooth" });
    },
    error(text) { this.show("danger", text); },
    warn(text) { this.show("warning", text); },
    info(text) { this.show("info", text); },
    success(text) { this.show("success", text); },
    clear() {
      const box = $("toolMessage");
      if (box) box.replaceChildren();
    },
  };

  /* ----------------------------------------------------------------- */
  /*  Busy indicator                                                    */
  /* ----------------------------------------------------------------- */

  let busyDepth = 0;

  function busy(text = "Working…") {
    busyDepth += 1;
    const btn = $("processBtn");
    const indicator = $("busyIndicator");
    const busyText = $("busyText");
    if (btn) btn.disabled = true;
    if (busyText) busyText.textContent = text;
    if (indicator) indicator.classList.remove("d-none");
    document.querySelectorAll("[data-tool-options]").forEach((el) => el.classList.add("is-busy"));
  }

  function idle() {
    busyDepth = Math.max(0, busyDepth - 1);
    if (busyDepth > 0) return;
    const btn = $("processBtn");
    const indicator = $("busyIndicator");
    if (btn) btn.disabled = false;
    if (indicator) indicator.classList.add("d-none");
    document.querySelectorAll("[data-tool-options]").forEach((el) => el.classList.remove("is-busy"));
  }

  /** Change the text next to the spinner without touching the busy state. */
  function progress(text) {
    const busyText = $("busyText");
    if (busyText) busyText.textContent = text;
  }

  /* Let the browser paint the spinner before heavy synchronous work. */
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

  /* ----------------------------------------------------------------- */
  /*  Errors                                                            */
  /* ----------------------------------------------------------------- */

  /**
   * A failure the tool can explain to the visitor. `category` is what the site's analytics
   * records (one of the fixed names in analytics/models.py; "input" when not given), and
   * `link` ({ href, text }) adds a link to another tool after the message.
   */
  class ToolError extends Error {
    constructor(message, { category = "input", link = null } = {}) {
      super(message);
      this.name = "ToolError";
      this.friendly = true;
      this.category = category;
      this.link = link;
    }
  }

  const PASSWORD_MESSAGE = "This PDF is password-protected. Remove the password with the Unlock PDF tool on this site, then try again.";
  const RESTRICTED_MESSAGE = "This PDF opens without a password, but it is protected against changes. Remove the restrictions with the Unlock PDF tool on this site (leave its password field empty), then try again.";
  // pdf-lib refuses both kinds alike and does not say which one it was.
  const PROTECTED_MESSAGE = "This PDF is protected by a password or by restrictions on changing it. Remove them with the Unlock PDF tool on this site, then try again.";
  const UNLOCK_LINK = { href: "/tools/unlock-pdf/", text: "Open Unlock PDF" };
  const OCR_LINK = { href: "/tools/ocr-pdf/", text: "Open OCR PDF" };

  /** The ToolError for a password-protected file (links to Unlock PDF). */
  function passwordError() {
    return new ToolError(PASSWORD_MESSAGE, { category: "password", link: UNLOCK_LINK });
  }

  /** True when a file open in PDF.js is encrypted with restrictions (PDF.js 5 gave an array here, 6 gives a Set). */
  async function isRestricted(pdf) {
    return Boolean(await pdf.getPermissions());
  }

  /**
   * Stop early when a file open in PDF.js may not be changed (an owner password sets
   * restrictions). It opens and previews like any other, but pdf-lib refuses to load it,
   * and the visitor would hear that only after placing a signature or marking pages.
   */
  async function requireEditable(pdf) {
    if (await isRestricted(pdf)) {
      throw new ToolError(RESTRICTED_MESSAGE, { category: "password", link: UNLOCK_LINK });
    }
  }

  function friendlyMessage(error) {
    if (!error) return "Something went wrong. Please try again.";
    if (error.friendly) return error.message;

    const name = error.name || "";
    const text = String(error.message || error);

    if (name === "EncryptedPDFError" || /encrypted/i.test(text)) {
      return PROTECTED_MESSAGE;
    }
    if (/^INCOMPLETE_PDF/.test(text)) {
      return "This PDF is incomplete: a part of the file is missing, usually because a download or copy was cut off. Get the file again, then try again.";
    }
    if (name === "InvalidPDFException" || /Failed to parse PDF|No PDF header|Expected instance of PDF|Trying to parse invalid object|is not a PDF/i.test(text)) {
      return "This file could not be read as a PDF. It may be damaged, or it may not be a PDF at all.";
    }
    if (/out of memory|allocation failed|Array buffer allocation/i.test(text)) {
      return "The browser ran out of memory while processing this file. Try a smaller file, or close other tabs and try again.";
    }
    const category = errorCategory(error);
    if (category === "file-changed") {
      return "The browser can no longer read this file: it was changed, moved or replaced after you added it (or it was still downloading or syncing, e.g. in OneDrive or Google Drive). Add the file again, then try again.";
    }
    if (category === "network") {
      return "A part of this tool could not be downloaded. Check your internet connection and try again.";
    }
    if (category === "browser") {
      return "This browser is missing a feature this tool needs. Please update your browser, or try another one, and try again.";
    }
    return "Something went wrong while processing the file. Please check that it is a valid PDF and try again.";
  }

  /** Fixed category of a failure for the site's own analytics; never the message itself. */
  function errorCategory(error) {
    if (error && error.cause) return errorCategory(error.cause);  // a ToolError wrapping the real failure
    if (error && error.friendly) return error.category || "input";
    const name = (error && error.name) || "";
    const text = String((error && (error.message || error)) || "");
    if (name === "EncryptedPDFError" || name === "PasswordException" || /encrypted/i.test(text)) return "password";
    // The file on disk changed (re-saved, moved, deleted, still syncing) after it was picked:
    // the browser refuses to read the old reference. Chrome/Edge/Firefox call it NotReadableError.
    if (name === "NotReadableError" || /requested file could not be read|file could not be read/i.test(text)) return "file-changed";
    if (name === "InvalidPDFException" || /^INCOMPLETE_PDF|Failed to parse PDF|No PDF header|Expected instance of PDF|Trying to parse invalid object|is not a PDF|Invalid PDF structure/i.test(text)) return "unreadable";
    if (/out of memory|allocation failed|Array buffer allocation/i.test(text) || (name === "RangeError" && /array buffer|array length/i.test(text))) return "memory";
    // A file the page needed (OCR language data, the OCR or qpdf engine) did not download.
    if (name === "NetworkError" || /Failed to fetch|NetworkError|Load failed|network error|Failed to load|Importing a module script failed|dynamically imported module|importScripts/i.test(text)) return "network";
    // The browser lacks a feature the code uses: usually an old browser version. Only
    // names of newer built-ins count; a plain "x is not a function" is just as often a
    // damaged PDF confusing pdf-lib, which stays "other".
    if (name === "ReferenceError" || /Can't find variable|async iterable|asyncIterator|toHex|fromBase64|toBase64|sumPrecise|withResolvers|getOrInsert|transferToFixedLength|structuredClone|OffscreenCanvas|DecompressionStream|CompressionStream/i.test(text)) return "browser";
    // The WebAssembly engines (OCR, qpdf) failed to start or crashed.
    if (/^(CompileError|LinkError|RuntimeError)$/.test(name) || /WebAssembly|wasm|Aborted\(/i.test(text)) return "engine";
    return "other";
  }

  /** Show a failure to the visitor, with a link to the tool that helps when there is one. */
  function showError(error) {
    messages.error(friendlyMessage(error));
    let link = (error && error.link) || (error && error.cause && error.cause.link) || null;
    if (!link && errorCategory(error) === "password") link = UNLOCK_LINK;
    if (!link || window.location.pathname === link.href) return;
    const alert = document.querySelector("#toolMessage .alert");
    if (!alert) return;
    const a = document.createElement("a");
    a.href = link.href;
    a.className = "alert-link ms-1";
    a.textContent = `${link.text} →`;
    alert.append(" ", a);
  }

  function reportError(error) {
    try {
      if (window.tpError) window.tpError(errorCategory(error));
    } catch (e) { /* analytics must never break a tool */ }
  }

  /* ----------------------------------------------------------------- */
  /*  Page ranges                                                       */
  /* ----------------------------------------------------------------- */

  /**
   * Parse "1-3, 5, 8-10" into a sorted list of unique page numbers.
   * Pages outside 1..totalPages are reported, not silently dropped.
   * Throws ToolError on malformed input.
   */
  function parsePageRanges(input, totalPages) {
    const pages = new Set();
    const outOfRange = [];
    // "1 - 3" and the long dashes phones and word processors put in ("1–3") mean 1-3.
    const text = String(input || "").replace(/\s*[-\u2010-\u2015\u2212]\s*/g, "-").trim();

    if (!text) return [];

    for (let part of text.split(/[,;\s]+/)) {
      part = part.trim();
      if (!part) continue;

      const match = part.match(/^(\d+)(?:-(\d+))?$/);
      if (!match) {
        throw new ToolError(`"${part}" is not a valid page or range. Use numbers and ranges like 1-3,5,8-10.`, { category: "pages" });
      }

      const start = Number(match[1]);
      const end = match[2] !== undefined ? Number(match[2]) : start;

      if (start < 1 || end < 1) {
        throw new ToolError("Page numbers start at 1.", { category: "pages" });
      }
      if (end < start) {
        throw new ToolError(`The range "${part}" ends before it starts.`, { category: "pages" });
      }

      if (totalPages && start > totalPages) {
        outOfRange.push(part);
        continue;
      }

      const last = totalPages ? Math.min(end, totalPages) : end;
      if (!totalPages && last - start > 10000) {
        throw new ToolError(`The range "${part}" is too large.`, { category: "pages" });
      }
      if (totalPages && end > totalPages) {
        outOfRange.push(part);
      }
      for (let i = start; i <= last; i++) pages.add(i);
    }

    if (outOfRange.length && !pages.size) {
      throw new ToolError(`This PDF has ${totalPages} page${totalPages === 1 ? "" : "s"}, so ${outOfRange.join(", ")} is out of range.`, { category: "pages" });
    }

    return Array.from(pages).sort((a, b) => a - b);
  }

  /** Compact a sorted page list into "1-3,5,8-10". */
  function formatPageRanges(pages) {
    const sorted = Array.from(new Set(pages)).sort((a, b) => a - b);
    const parts = [];
    let i = 0;
    while (i < sorted.length) {
      let j = i;
      while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
      parts.push(j > i + 1 ? `${sorted[i]}-${sorted[j]}` : j === i + 1 ? `${sorted[i]},${sorted[j]}` : `${sorted[i]}`);
      i = j + 1;
    }
    return parts.join(",");
  }

  /* ----------------------------------------------------------------- */
  /*  Filenames                                                         */
  /* ----------------------------------------------------------------- */

  function baseName(filename) {
    return String(filename || "")
      .replace(/\.[^.]+$/, "")
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
      // No leading dots: a file called "...pdf" would otherwise give "..", which as a
      // folder name inside a ZIP points outside the folder the ZIP is unpacked to.
      .replace(/^[.\s]+/, "")
      .trim()
      .slice(0, 80);
  }

  /** "Annual report.pdf" + "merged" -> "Annual report-merged.pdf" */
  function makeFilename(originalName, suffix, extension = "pdf") {
    const base = baseName(originalName) || "TrustPDF";
    return suffix ? `${base}-${suffix}.${extension}` : `${base}.${extension}`;
  }

  /* ----------------------------------------------------------------- */
  /*  PDF loading                                                       */
  /* ----------------------------------------------------------------- */

  async function loadPdf(fileOrBytes, options = {}) {
    if (typeof PDFLib === "undefined") {
      throw new ToolError("The PDF library did not load. Please refresh the page.", { category: "network" });
    }
    const bytes = fileOrBytes instanceof Uint8Array
      ? fileOrBytes
      : new Uint8Array(await fileOrBytes.arrayBuffer());

    // updateMetadata:false keeps the file's own Producer/Creator/dates
    // instead of stamping "pdf-lib" on them.
    const doc = await PDFLib.PDFDocument.load(bytes, { updateMetadata: false, ...options });
    if (window.TrustPDFPageCopy) {
      window.TrustPDFPageCopy.fixPageTree(doc);  // page trees pdf-lib cannot walk
      window.TrustPDFPageCopy.requireComplete(doc, bytes);
    }
    return doc;
  }

  /** Copy Info-dictionary fields from one document to another. */
  function copyMetadata(source, target) {
    const title = source.getTitle();
    const author = source.getAuthor();
    const subject = source.getSubject();
    const keywords = source.getKeywords();
    if (title) target.setTitle(title);
    if (author) target.setAuthor(author);
    if (subject) target.setSubject(subject);
    if (keywords) target.setKeywords(keywords.split(/[,;]\s*/).filter(Boolean));
  }

  /** A new document that says it was made with TrustPDF, nothing more. */
  async function createPdf() {
    const doc = await PDFLib.PDFDocument.create();
    doc.setProducer("TrustPDF (pdf-lib)");
    doc.setCreator("TrustPDF");
    return doc;
  }

  /* ----------------------------------------------------------------- */
  /*  Drawing on pages (page numbers, watermarks)                       */
  /* ----------------------------------------------------------------- */

  function pageRotation(page) {
    return ((page.getRotation().angle % 360) + 360) % 360;
  }

  /**
   * The part of the page a reader shows: the crop box, but never more than the page itself.
   * Some programs write a crop box larger than the page; readers cut it off, and anything
   * placed by the larger box (a page number at its edge) would be out of sight.
   */
  function visibleBox(page) {
    const media = page.getMediaBox();
    const crop = page.getCropBox();
    const x = Math.max(media.x, crop.x);
    const y = Math.max(media.y, crop.y);
    const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
    const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : media;
  }

  /** The page size the reader sees, after the page's /Rotate is applied. */
  function visualSize(page) {
    const box = visibleBox(page);
    const turned = pageRotation(page) % 180 !== 0;
    return turned ? { width: box.height, height: box.width } : { width: box.width, height: box.height };
  }

  /**
   * Map a point from visual coordinates (origin bottom-left of the page as
   * displayed, after /Rotate) to the page's own coordinate space.
   */
  function visualToPage(page, x, y) {
    const rotation = pageRotation(page);
    const box = visibleBox(page);
    let px = x;
    let py = y;
    if (rotation === 90) { px = box.width - y; py = x; }
    else if (rotation === 180) { px = box.width - x; py = box.height - y; }
    else if (rotation === 270) { px = y; py = box.height - x; }
    return { x: box.x + px, y: box.y + py, rotation };
  }

  /**
   * Draw text in visual coordinates: (x, y) is the start of the baseline and
   * `angle` turns the text counter-clockwise. Pages with /Rotate 90, 180 or
   * 270 get their text upright anyway.
   */
  function drawTextVisual(page, text, { x, y, angle = 0, ...options }) {
    const p = visualToPage(page, x, y);
    page.drawText(text, { ...options, x: p.x, y: p.y, rotate: PDFLib.degrees((angle + p.rotation) % 360) });
  }

  /**
   * Draw an embedded image with its bottom-left corner at visual (x, y),
   * turned counter-clockwise by `angle` around that corner.
   */
  function drawImageVisual(page, image, { x, y, width, height, angle = 0, ...options }) {
    const p = visualToPage(page, x, y);
    page.drawImage(image, { ...options, x: p.x, y: p.y, width, height, rotate: PDFLib.degrees((angle + p.rotation) % 360) });
  }

  /** Draw an embedded page (PDFEmbeddedPage) with its bottom-left corner at visual (x, y). */
  function drawPageVisual(page, embedded, { x, y, width, height, ...options }) {
    const p = visualToPage(page, x, y);
    page.drawPage(embedded, { ...options, x: p.x, y: p.y, width, height, rotate: PDFLib.degrees(p.rotation) });
  }

  /** True when every character of `text` has a glyph in `font`. */
  function canEncode(font, text) {
    const known = new Set(font.getCharacterSet());
    for (const ch of text) {
      if (!known.has(ch.codePointAt(0))) return false;
    }
    return true;
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new ToolError("A part of the tool could not be loaded. Please check your connection and refresh the page.", { category: "network" }));
      document.head.appendChild(el);
    });
  }

  let fontkitPromise = null;
  const fontBytes = {};

  /**
   * A font for `text` in `doc`. Plain Western text uses the standard PDF font
   * (nothing to download, nothing added to the file). Anything else, such as
   * č, ž, Greek or Cyrillic, gets Noto Sans, loaded on demand from this site
   * and embedded as a subset. Throws ToolError for characters Noto Sans lacks.
   */
  async function textFont(doc, text, { bold = false } = {}) {
    const standard = await doc.embedFont(PDFLib.StandardFonts[bold ? "HelveticaBold" : "Helvetica"]);
    if (canEncode(standard, text)) return standard;

    const url = bold ? ASSETS.fontBold : ASSETS.fontRegular;
    if (!ASSETS.fontkitSrc || !url) throw new ToolError("This text needs a font that is not available on this page.");
    busy("Loading a font for these characters (0.8 MB, once)…");
    try {
      if (!fontkitPromise) {
        fontkitPromise = loadScript(ASSETS.fontkitSrc).catch((error) => { fontkitPromise = null; throw error; });
      }
      await fontkitPromise;
      if (!fontBytes[url]) {
        const response = await fetch(url);
        if (!response.ok) throw new ToolError("The font could not be loaded. Please check your connection and try again.", { category: "network" });
        fontBytes[url] = new Uint8Array(await response.arrayBuffer());
      }
    } finally {
      idle();
    }
    doc.registerFontkit(window.fontkit);
    const font = await doc.embedFont(fontBytes[url], { subset: true });
    const known = new Set(font.getCharacterSet());
    for (const ch of text) {
      if (ch !== " " && !known.has(ch.codePointAt(0))) {
        throw new ToolError(`The character "${ch}" is not supported. Latin (including č, š, ž), Greek and Cyrillic letters, digits and common punctuation are.`);
      }
    }
    return font;
  }

  /* ----------------------------------------------------------------- */
  /*  Worker                                                            */
  /* ----------------------------------------------------------------- */

  /**
   * Run one operation of trustpdf-worker.js off the main thread and return
   * its result. `transfer` lists ArrayBuffers to hand over without copying.
   * The worker lives for this one call, so its memory is freed afterwards.
   */
  function runInWorker(op, payload, { transfer = [], onProgress } = {}) {
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = new Worker(ASSETS.workerSrc);
      } catch (_) {
        reject(new ToolError("This browser could not start the PDF engine. Please update your browser and try again.", { category: "browser" }));
        return;
      }
      const done = (fn, value) => { worker.terminate(); fn(value); };
      worker.onmessage = ({ data }) => {
        if (data.progress) {
          if (onProgress) onProgress(data.progress);
        } else if (data.error) {
          const error = new Error(data.error.message);
          error.name = data.error.name;
          error.index = data.error.index;
          done(reject, error);
        } else {
          done(resolve, data.result);
        }
      };
      worker.onerror = (event) => {
        event.preventDefault();
        done(reject, new Error(event.message || "The PDF engine stopped unexpectedly."));
      };
      worker.postMessage({
        op,
        pdflib: new URL(ASSETS.pdflibSrc, location.href).href,
        pagecopy: new URL(ASSETS.pagecopySrc, location.href).href,
        ...payload,
      }, transfer);
    });
  }

  /* ----------------------------------------------------------------- */
  /*  Download manager                                                  */
  /* ----------------------------------------------------------------- */

  const download = {
    blobUrl: null,
    filename: null,

    prepare(bytesOrBlob, filename, type = "application/pdf") {
      this.clear();
      const blob = bytesOrBlob instanceof Blob ? bytesOrBlob : new Blob([bytesOrBlob], { type });
      this.blobUrl = URL.createObjectURL(blob);
      this.filename = filename;
      this.size = blob.size;
      this.bytes = bytesOrBlob instanceof Blob ? null : bytesOrBlob;
    },

    trigger(event) {
      if (event) event.preventDefault();
      if (!this.blobUrl || !this.filename) {
        messages.warn("Please process the file first.");
        return;
      }
      const link = document.createElement("a");
      link.href = this.blobUrl;
      link.download = this.filename;
      link.rel = "noopener";
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    },

    clear() {
      if (this.blobUrl) URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
      this.filename = null;
      this.size = 0;
      this.bytes = null;
    },
  };

  function formatSize(bytes) {
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  /* ----------------------------------------------------------------- */
  /*  File handler                                                      */
  /* ----------------------------------------------------------------- */

  const ACCEPT_PRESETS = {
    pdf: { mimes: ["application/pdf"], extensions: [".pdf"], label: "PDF files" },
    // JPG and PNG go into a PDF as they are; the others are decoded by the browser first
    // (HEIC only where the browser can show it, which today means Safari).
    image: {
      mimes: ["image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/avif", "image/heic", "image/heif"],
      extensions: [".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif", ".heic", ".heif"],
      label: "JPG, PNG, WebP, GIF, BMP, AVIF or HEIC images",
    },
  };

  // On a touch screen a drag starts after holding an item for a moment; a plain swipe
  // over the list scrolls the page, as it does everywhere else.
  const TOUCH_DRAG = { delay: 180, delayOnTouchOnly: true, touchStartThreshold: 5 };

  const naturalOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

  /**
   * The files of a drop that contains folders, folders walked to any depth, each folder's
   * files in natural name order ("scan 2" before "scan 10"). Returns null when no folder
   * was dropped (or the browser cannot walk them); the caller then uses the plain file list.
   * Must be called inside the drop event: the entries are only readable there.
   */
  function droppedFolderFiles(dataTransfer) {
    const items = Array.from((dataTransfer && dataTransfer.items) || []).filter((item) => item.kind === "file");
    const entries = items.map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null));
    if (!entries.some((entry) => entry && entry.isDirectory)) return null;

    const fileOf = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));
    const children = (dir) => new Promise((resolve, reject) => {
      const reader = dir.createReader();
      const all = [];
      // readEntries hands out a folder in batches; an empty batch is the end.
      const next = () => reader.readEntries((batch) => {
        if (!batch.length) resolve(all);
        else { all.push(...batch); next(); }
      }, reject);
      next();
    });
    const walk = async (entry, out) => {
      if (entry.isFile) {
        // Files the system keeps in every folder are not the visitor's documents.
        if (!/^(\.|Thumbs\.db$|desktop\.ini$)/i.test(entry.name)) out.push(await fileOf(entry));
        return;
      }
      const inside = (await children(entry)).sort((a, b) => naturalOrder.compare(a.name, b.name));
      for (const child of inside) await walk(child, out);
    };
    return (async () => {
      const out = [];
      for (const entry of entries.filter(Boolean)) await walk(entry, out);
      return out;
    })();
  }

  class FileHandler {
    constructor(options) {
      this.dropZone = $(options.dropZoneId || "dropZone");
      this.input = $(options.inputId || "fileInput");
      this.fileList = options.fileListId ? $(options.fileListId) : null;
      this.totalSizeDisplay = options.totalSizeId ? $(options.totalSizeId) : null;
      this.fileInfo = $("fileInfo");
      this.sortButton = $("sortFilesBtn");

      this.multiple = Boolean(options.multiple);
      this.sortable = Boolean(options.sortable);
      this.accept = ACCEPT_PRESETS[options.accept] || ACCEPT_PRESETS.pdf;
      this.onChange = options.onChange || null;

      this.fileMap = new Map();
      this.loadedFile = null;
      this.sortableList = null;
      this.locked = false;

      this.originalDropZoneHTML = this.dropZone.innerHTML;

      this.bindDropZoneEvents();
      this.bindInputEvent();
      this.initSortable();
      if (this.sortButton) this.sortButton.addEventListener("click", () => this.sortByName());
    }

    bindDropZoneEvents() {
      // Dropping outside the drop zone must not open the file in the tab.
      window.addEventListener("dragover", (e) => e.preventDefault());
      window.addEventListener("drop", (e) => e.preventDefault());

      const open = () => {
        if (!this.locked && this.input) this.input.click();
      };

      this.dropZone.addEventListener("click", (e) => {
        if (e.target === this.input) return;
        open();
      });
      this.dropZone.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
      this.dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (!this.locked) this.dropZone.classList.add("border-primary");
      });
      this.dropZone.addEventListener("dragleave", () => {
        this.dropZone.classList.remove("border-primary");
      });
      this.dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        this.dropZone.classList.remove("border-primary");
        if (this.locked) return;
        const plain = Array.from(e.dataTransfer.files);
        const fromFolders = this.multiple ? droppedFolderFiles(e.dataTransfer) : null;
        if (!fromFolders) {
          this.handleFiles(plain);
          return;
        }
        fromFolders.then((files) => {
          if (this.locked) return;
          if (files.length) this.handleFiles(files);
          else messages.warn(`That folder has no ${this.accept.label} in it.`);
        }, () => this.handleFiles(plain));
      });
    }

    bindInputEvent() {
      if (!this.input) return;
      this.input.addEventListener("change", (e) => {
        this.handleFiles(e.target.files);
        // Allow choosing the same file again after removing it.
        e.target.value = "";
      });
    }

    initSortable() {
      if (this.sortable && this.fileList && typeof Sortable !== "undefined") {
        this.sortableList = new Sortable(this.fileList, {
          animation: 150,
          ...TOUCH_DRAG,
          onEnd: () => this.changed(),
        });
      }
    }

    isAccepted(file) {
      if (!file) return false;
      const name = file.name.toLowerCase();
      if (this.accept.mimes.includes(file.type)) return true;
      // Some browsers/OSes report an empty or generic MIME type; fall back to the extension.
      return this.accept.extensions.some((ext) => name.endsWith(ext));
    }

    handleFiles(files) {
      if (!files || !files.length) return;
      messages.clear();

      const rejected = [];
      const accepted = [];
      for (const file of files) {
        (this.isAccepted(file) ? accepted : rejected).push(file);
      }

      if (rejected.length) {
        const names = rejected.map((f) => f.name).slice(0, 3).join(", ");
        const more = rejected.length > 3 ? ` and ${rejected.length - 3} more` : "";
        messages.warn(`Only ${this.accept.label} are supported. Skipped: ${names}${more}.`);
      }

      if (!accepted.length) return;

      if (this.multiple) {
        let added = 0;
        for (const file of accepted) {
          if (this.addFile(file)) added += 1;
        }
        if (!added && accepted.length) {
          messages.info("Those files are already in the list.");
        }
      } else {
        this.setInfo(""); // what it says is about the file before this one
        this.setSingleFile(accepted[0]);
      }

      this.updateTotalSize();
      this.changed();
    }

    addFile(file) {
      const key = this.getFileKey(file);
      if (this.fileMap.has(key)) return false;
      this.fileMap.set(key, file);

      if (!this.fileList) return true;

      const li = document.createElement("li");
      li.className = "list-group-item";
      li.dataset.filekey = key;

      const wrapper = document.createElement("div");
      wrapper.className = "d-flex align-items-center file-name";

      const icon = document.createElement("i");
      icon.className = this.getIconClass(file);
      icon.setAttribute("aria-hidden", "true");

      const span = document.createElement("span");
      span.textContent = `${file.name} (${formatSize(file.size)})`;

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "btn btn-sm btn-outline-danger flex-shrink-0";
      removeBtn.textContent = "Remove";
      removeBtn.setAttribute("aria-label", `Remove ${file.name}`);
      removeBtn.dataset.tpEvent = "Remove file";  // fixed analytics name, never the file name
      removeBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        this.fileMap.delete(key);
        li.remove();
        this.updateTotalSize();
        this.changed();
      });

      wrapper.append(icon, span);
      li.append(wrapper, removeBtn);
      this.fileList.appendChild(li);
      return true;
    }

    setSingleFile(file) {
      this.loadedFile = file;
      this.dropZone.replaceChildren();

      const wrapper = document.createElement("div");
      wrapper.className = "d-flex align-items-center justify-content-center flex-wrap gap-2";

      const icon = document.createElement("i");
      icon.className = this.getIconClass(file);
      icon.setAttribute("aria-hidden", "true");

      const text = document.createElement("span");
      text.className = "fw-bold text-success file-name";
      text.textContent = `${file.name} (${formatSize(file.size)})`;

      const hint = document.createElement("span");
      hint.className = "text-body-secondary small w-100";
      hint.textContent = "Click or drop another file to replace it";

      wrapper.append(icon, text, hint);
      this.dropZone.appendChild(wrapper);
    }

    getFileKey(file) {
      return `${file.name}_${file.size}_${file.lastModified}`;
    }

    getIconClass(file) {
      if (file.type.startsWith("image/") || ACCEPT_PRESETS.image.extensions.some((ext) => file.name.toLowerCase().endsWith(ext))) {
        return "bi bi-file-earmark-image-fill text-primary me-2";
      }
      return "bi bi-file-earmark-pdf-fill text-danger me-2";
    }

    getFiles() {
      if (this.multiple) {
        if (this.fileList) {
          return Array.from(this.fileList.querySelectorAll("li"))
            .map((li) => this.fileMap.get(li.dataset.filekey))
            .filter(Boolean);
        }
        return Array.from(this.fileMap.values());
      }
      return this.loadedFile ? [this.loadedFile] : [];
    }

    getSingleFile() {
      return this.loadedFile;
    }

    setInfo(text) {
      if (this.fileInfo) this.fileInfo.textContent = text || "";
    }

    /** Put the list in natural name order: "IMG_2" before "IMG_10". */
    sortByName() {
      if (!this.fileList || this.locked) return;
      const name = (li) => (this.fileMap.get(li.dataset.filekey) || { name: "" }).name;
      const items = Array.from(this.fileList.children).sort((a, b) => naturalOrder.compare(name(a), name(b)));
      this.fileList.append(...items);
      this.changed();
    }

    /** "Sort by name" is only worth showing for a list that can be ordered and has two files. */
    syncSortButton() {
      if (!this.sortButton) return;
      this.sortButton.classList.toggle("d-none", this.locked || !this.sortable || this.fileMap.size < 2);
    }

    updateTotalSize() {
      this.syncSortButton();
      if (!this.totalSizeDisplay) return;
      const files = this.getFiles();
      if (!files.length) {
        this.totalSizeDisplay.textContent = "";
        return;
      }
      const totalBytes = files.reduce((acc, file) => acc + file.size, 0);
      this.totalSizeDisplay.textContent = `${files.length} file${files.length === 1 ? "" : "s"} · Total size: ${formatSize(totalBytes)}`;
    }

    changed() {
      const change = (this.change = (this.change || 0) + 1);
      this.loadError = null;
      if (this.onChange) {
        Promise.resolve(this.onChange(this.getFiles())).catch((error) => {
          if (change !== this.change) return; // about a file that has been replaced since
          this.loadError = error;
          if (!error || !error.friendly) console.error(error);
          reportError(error);
          showError(error);
        });
      }
    }

    /** Freeze the list while processing / after processing. */
    lock() {
      this.locked = true;
      this.dropZone.classList.add("is-busy");
      this.dropZone.setAttribute("aria-disabled", "true");
      if (this.fileList) {
        this.fileList.querySelectorAll("button").forEach((btn) => btn.classList.add("d-none"));
      }
      if (this.sortableList) this.sortableList.option("disabled", true);
      this.syncSortButton();
    }

    /** Undo lock() after a failed run, so the files can be changed and tried again. */
    unlock() {
      this.locked = false;
      this.dropZone.classList.remove("is-busy");
      this.dropZone.removeAttribute("aria-disabled");
      if (this.fileList) {
        this.fileList.querySelectorAll("button").forEach((btn) => btn.classList.remove("d-none"));
      }
      if (this.sortableList) this.sortableList.option("disabled", false);
      this.syncSortButton();
    }

    reset() {
      this.locked = false;
      this.fileMap.clear();
      this.loadedFile = null;
      this.dropZone.classList.remove("is-busy");
      this.dropZone.removeAttribute("aria-disabled");

      if (this.fileList) this.fileList.replaceChildren();

      this.dropZone.innerHTML = this.originalDropZoneHTML;
      this.input = this.dropZone.querySelector('input[type="file"]');
      if (this.input) {
        this.input.value = "";
        this.bindInputEvent();
      }

      this.setInfo("");
      this.updateTotalSize();

      if (this.sortableList) {
        this.sortableList.destroy();
        this.sortableList = null;
      }
      this.initSortable();
      this.changed();
    }
  }

  /* ----------------------------------------------------------------- */
  /*  Tool wiring                                                       */
  /* ----------------------------------------------------------------- */

  const state = { config: null, fileHandler: null };
  const lockables = []; // page pickers and other widgets with lock() / unlock()

  function showDownloadArea(show) {
    const area = $("downloadArea");
    if (area) area.classList.toggle("d-none", !show);
  }

  function showProcessButton(show) {
    const btn = $("processBtn");
    if (btn) btn.classList.toggle("d-none", !show);
  }

  /**
   * Call when a tool has produced output bytes. Shows the download area and
   * freezes the inputs until "Start again".
   */
  function finish(bytes, filename, { type = "application/pdf", note } = {}) {
    download.prepare(bytes, filename, type);

    const btn = $("downloadBtn");
    if (btn) {
      btn.dataset.filename = filename;
      const label = btn.querySelector("[data-download-label]");
      if (label) label.textContent = btn.dataset.label || label.textContent;
    }
    const name = $("downloadName");
    if (name) name.textContent = `${filename} · ${formatSize(download.size)}`;

    showProcessButton(false);
    if (state.fileHandler) state.fileHandler.lock();
    showDownloadArea(true);
    messages.success(note || "Done. Your file is ready to save.");
    const area = $("downloadArea");
    if (area) area.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  /**
   * Run a tool's main function with busy state and error handling.
   */
  async function runTool(fn, busyText) {
    messages.clear();
    busy(busyText);
    await nextFrame();
    try {
      await fn();
    } catch (error) {
      if (!error || !error.friendly) console.error(error);
      reportError(error);
      showError(error);
      showProcessButton(true);
      // A tool locks its inputs before the heavy work; a failed run must hand them back.
      if (state.fileHandler) state.fileHandler.unlock();
      lockables.forEach((item) => item.unlock());
    } finally {
      // A step that threw between busy() and idle() must not leave the spinner on.
      busyDepth = 1;
      idle();
    }
  }

  function startAgain() {
    download.clear();
    messages.clear();
    if (state.fileHandler) state.fileHandler.reset();
    showDownloadArea(false);
    showProcessButton(true);
    if (state.config && typeof state.config.reset === "function") {
      state.config.reset();
    }
    const dz = $("dropZone");
    if (dz) dz.focus();
  }

  /**
   * config = {
   *   files: { multiple, sortable, accept: 'pdf'|'image', fileListId, totalSizeId, onChange },
   *   busyText: 'Merging…',
   *   process: async () => { ... TrustPDF.finish(bytes, name) },
   *   reset: () => { ... },
   * }
   */
  function initTool(config) {
    state.config = config;
    state.fileHandler = new FileHandler({ dropZoneId: "dropZone", inputId: "fileInput", ...(config.files || {}) });

    const processBtn = $("processBtn");
    if (processBtn) {
      processBtn.addEventListener("click", () => {
        // Visitors often press the big button first, before choosing a file. That is not a
        // failure: open the file picker for them (still inside the click, so the browser allows
        // it) and leave a hint in case they close the picker.
        const handler = state.fileHandler;
        if (handler && !handler.locked && !handler.getFiles().length) {
          const what = handler.multiple ? handler.accept.label : `a ${handler.accept.label.replace(/ files$/, "")} file`;
          messages.info(`Choose ${what} first: drop ${handler.multiple ? "them" : "it"} on the box above, or click the box to select from your device.`);
          if (handler.input) handler.input.click();
          return;
        }
        // The chosen file could not be opened: running the tool on it anyway would fail with a
        // stranger message, or save a file with nothing done to it. Try to open it once more
        // (the cause may have been a lost connection) and say again what is wrong with it.
        if (handler && !handler.multiple && handler.loadError) {
          messages.clear();
          handler.changed();
          return;
        }
        runTool(config.process, config.busyText);
      });
    }
    const downloadBtn = $("downloadBtn");
    if (downloadBtn) {
      downloadBtn.addEventListener("click", (e) => download.trigger(e));
    }
    const startAgainBtn = $("startAgainBtn");
    if (startAgainBtn) {
      startAgainBtn.addEventListener("click", startAgain);
    }

    return state.fileHandler;
  }

  window.TrustPDF = {
    $,
    messages,
    busy,
    idle,
    nextFrame,
    ToolError,
    friendlyMessage,
    reportError,
    errorCategory,
    PASSWORD_MESSAGE,
    passwordError,
    isRestricted,
    requireEditable,
    TOUCH_DRAG,
    showError,
    UNLOCK_LINK,
    OCR_LINK,
    lockables,
    parsePageRanges,
    formatPageRanges,
    makeFilename,
    formatSize,
    loadPdf,
    createPdf,
    copyMetadata,
    visualSize,
    visualToPage,
    drawTextVisual,
    drawImageVisual,
    drawPageVisual,
    textFont,
    runInWorker,
    progress,
    download,
    FileHandler,
    initTool,
    runTool,
    finish,
    startAgain,
    get fileHandler() { return state.fileHandler; },
  };
})();
