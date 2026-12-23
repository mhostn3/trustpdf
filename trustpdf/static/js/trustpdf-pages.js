/*
  TrustPDF page picker: renders page thumbnails with PDF.js and lets the
  user click pages to select them (split, rotate, remove) or drag them
  into a new order (reorder).

  Thumbnails are rendered lazily as they scroll into view, one at a time,
  so a 300-page document does not freeze the browser. Loading a new file
  cancels any render still in progress and frees the previous document.

  Usage:
    const picker = new TrustPDF.PagePicker({
      container: 'pageGrid',       // <ul> element id
      mode: 'select' | 'sort',
      onChange: (picker) => {},
    });
    await picker.load(file);
    picker.getSelected()  -> [1-based page numbers]
    picker.setSelected([1, 2])
    picker.getOrder()     -> [0-based page indices in display order]
*/
(function () {
  "use strict";

  const script = document.currentScript;
  const PDFJS_SRC = script && script.dataset.pdfjsSrc;
  const PDFJS_WORKER = script && script.dataset.pdfjsWorker;

  // Files PDF.js fetches only when a PDF needs them: the decoders of scans (JBIG2) and JPEG 2000
  // pictures and of colour profiles, the character maps of Chinese, Japanese and Korean fonts, and
  // the standard fonts. Without them those pictures and texts are left out of the page without an
  // error, so a visitor would redact or convert a page and not see all that is on it.
  const folder = (url) => (url ? new URL(url, document.baseURI).href : null);
  const PDFJS_DATA = script ? {
    wasmUrl: folder(script.dataset.pdfjsWasm),
    cMapUrl: folder(script.dataset.pdfjsCmaps),
    standardFontDataUrl: folder(script.dataset.pdfjsFonts),
    iccUrl: folder(script.dataset.pdfjsIcc),
  } : {};

  /** PDF.js's loading task for the bytes of a file. Every tool opens files through this. */
  function pdfjsTask(pdfjsLib, data, options = {}) {
    return pdfjsLib.getDocument({ data, isEvalSupported: false, ...PDFJS_DATA, ...options });
  }

  let pdfjsPromise = null;

  // PDF.js reads text with `for await (... of readableStream)`. Safari (macOS and every
  // iOS browser, which all use WebKit) only supports that from version 27, and older
  // Chrome on Android from 124, so without this PDF to Text and OCR failed there.
  // The legacy PDF.js build we serve polyfills everything else it needs, but not this.
  if (typeof ReadableStream !== "undefined" && !ReadableStream.prototype[Symbol.asyncIterator]) {
    ReadableStream.prototype[Symbol.asyncIterator] = async function* () {
      const reader = this.getReader();
      let finished = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) { finished = true; return; }
          yield value;
        }
      } finally {
        if (!finished) await reader.cancel().catch(() => {});  // the loop was left early
        reader.releaseLock();
      }
    };
  }

  function loadPdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(PDFJS_SRC).then((pdfjsLib) => {
        pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        return pdfjsLib;
      });
    }
    return pdfjsPromise;
  }

  const THUMB_HEIGHT = 120;

  class PagePicker {
    constructor(options) {
      this.container = document.getElementById(options.container);
      this.wrapper = options.wrapper ? document.getElementById(options.wrapper) : null;
      this.mode = options.mode || "select";
      this.onChange = options.onChange || null;

      this.pdf = null;
      this.task = null;
      this.pageCount = 0;
      this.generation = 0;
      this.sortable = null;
      this.observer = null;
      this.queue = [];
      this.rendering = false;
      this.rotation = 0;
      this.locked = false;

      TrustPDF.lockables.push(this);
      this.container.classList.add("page-grid");
      if (this.mode === "sort") this.container.classList.add("sortable");

      this.container.addEventListener("click", (e) => this.handleClick(e));
      this.container.addEventListener("keydown", (e) => {
        // Reordering without a mouse: the arrow keys move the focused page.
        const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
        if (step && this.mode === "sort" && !this.locked) {
          const item = e.target.closest("li");
          const other = item && (step < 0 ? item.previousElementSibling : item.nextElementSibling);
          if (!item) return;
          e.preventDefault();
          if (!other) return;
          if (step < 0) other.before(item); else other.after(item);
          item.focus();
          this.changed();
          return;
        }
        if (e.key === " " || e.key === "Enter") {
          const li = e.target.closest("li");
          if (li) {
            e.preventDefault();
            this.toggle(li);
          }
        }
      });
    }

    /* ---------------- loading ---------------- */

    async load(file) {
      this.clear();
      const generation = this.generation;
      this.show(true);

      const pdfjsLib = await loadPdfjs();
      const data = new Uint8Array(await file.arrayBuffer());

      const task = pdfjsTask(pdfjsLib, data);
      let pdf;
      try {
        pdf = await task.promise;
      } catch (error) {
        if (generation !== this.generation) return;
        this.show(false);
        if (error && error.name === "PasswordException") {
          throw new TrustPDF.passwordError();
        }
        throw error;
      }

      if (generation !== this.generation) {
        task.destroy();
        return;
      }
      try {
        await TrustPDF.requireEditable(pdf);
      } catch (error) {
        task.destroy();
        if (generation !== this.generation) return;
        this.show(false);
        throw error;
      }
      if (generation !== this.generation) {
        task.destroy();
        return;
      }

      this.task = task;
      this.pdf = pdf;
      this.pageCount = pdf.numPages;

      const fragment = document.createDocumentFragment();
      for (let n = 1; n <= this.pageCount; n++) {
        fragment.appendChild(this.createItem(n));
      }
      this.container.replaceChildren(fragment);

      this.observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            this.observer.unobserve(entry.target);
            this.enqueue(entry.target, generation);
          }
        }
      }, { rootMargin: "300px 0px" });

      this.container.querySelectorAll("li").forEach((li) => this.observer.observe(li));

      if (this.mode === "sort" && typeof Sortable !== "undefined") {
        this.sortable = new Sortable(this.container, {
          animation: 150,
          ...TrustPDF.TOUCH_DRAG,
          onEnd: () => this.changed(),
        });
      }

      this.changed();
    }

    createItem(pageNumber) {
      const li = document.createElement("li");
      li.dataset.pageIndex = String(pageNumber - 1);
      li.dataset.pageNumber = String(pageNumber);
      li.tabIndex = 0;
      if (this.mode === "select") {
        li.setAttribute("role", "checkbox");
        li.setAttribute("aria-checked", "false");
      }
      li.setAttribute("aria-label", this.mode === "sort" ? `Page ${pageNumber}, move with the arrow keys` : `Page ${pageNumber}`);

      const placeholder = document.createElement("div");
      placeholder.className = "placeholder-glow";
      placeholder.style.height = `${THUMB_HEIGHT}px`;
      placeholder.innerHTML = '<span class="placeholder w-100 h-100 rounded"></span>';

      const label = document.createElement("span");
      label.className = "page-label";
      label.textContent = `Page ${pageNumber}`;

      li.append(placeholder, label);
      return li;
    }

    enqueue(li, generation) {
      this.queue.push({ li, generation });
      this.drain();
    }

    async drain() {
      if (this.rendering) return;
      this.rendering = true;
      try {
        while (this.queue.length) {
          const { li, generation } = this.queue.shift();
          if (generation !== this.generation || !this.pdf) continue;
          try {
            await this.renderThumbnail(li, generation);
          } catch (error) {
            console.error(error);
          }
        }
      } finally {
        this.rendering = false;
      }
    }

    async renderThumbnail(li, generation) {
      const pageNumber = Number(li.dataset.pageNumber);
      const page = await this.pdf.getPage(pageNumber);
      if (generation !== this.generation) return;

      const base = page.getViewport({ scale: 1 });
      const scale = (THUMB_HEIGHT * (window.devicePixelRatio || 1)) / Math.max(base.height, 1);
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.setAttribute("aria-hidden", "true");

      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      page.cleanup();

      if (generation !== this.generation) return;
      const placeholder = li.querySelector(".placeholder-glow");
      if (placeholder) placeholder.replaceWith(canvas);
    }

    /* ---------------- selection ---------------- */

    handleClick(e) {
      if (this.mode !== "select" || this.locked) return;
      const li = e.target.closest("li");
      if (li) this.toggle(li);
    }

    toggle(li) {
      if (this.mode !== "select" || this.locked) return;
      const selected = !li.classList.contains("selected");
      li.classList.toggle("selected", selected);
      li.setAttribute("aria-checked", String(selected));
      this.changed();
    }

    getSelected() {
      return Array.from(this.container.querySelectorAll("li.selected"))
        .map((li) => Number(li.dataset.pageNumber))
        .sort((a, b) => a - b);
    }

    setSelected(pages) {
      const set = new Set(pages);
      this.container.querySelectorAll("li").forEach((li) => {
        const on = set.has(Number(li.dataset.pageNumber));
        li.classList.toggle("selected", on);
        li.setAttribute("aria-checked", String(on));
      });
      this.applyRotationPreview();
    }

    selectAll(on = true) {
      this.setSelected(on ? Array.from({ length: this.pageCount }, (_, i) => i + 1) : []);
      this.changed();
    }

    getOrder() {
      return Array.from(this.container.querySelectorAll("li")).map((li) => Number(li.dataset.pageIndex));
    }

    /* ---------------- rotation preview ---------------- */

    setRotation(angle) {
      this.rotation = Number(angle) || 0;
      this.applyRotationPreview();
    }

    applyRotationPreview() {
      const selected = this.getSelected();
      const all = selected.length === 0;
      this.container.querySelectorAll("li").forEach((li) => {
        li.classList.remove("rotate-90", "rotate-180", "rotate-270");
        if (this.rotation && (all || li.classList.contains("selected"))) {
          li.classList.add(`rotate-${this.rotation}`);
        }
      });
    }

    /* ---------------- misc ---------------- */

    changed() {
      if (this.rotation) this.applyRotationPreview();
      if (this.onChange) this.onChange(this);
    }

    show(on) {
      if (this.wrapper) this.wrapper.classList.toggle("d-none", !on);
    }

    lock() {
      this.locked = true;
      if (this.sortable) this.sortable.option("disabled", true);
      this.container.classList.add("is-busy");
    }

    unlock() {
      this.locked = false;
      if (this.sortable) this.sortable.option("disabled", false);
      this.container.classList.remove("is-busy");
    }

    clear() {
      this.generation += 1;
      this.queue = [];
      if (this.observer) {
        this.observer.disconnect();
        this.observer = null;
      }
      if (this.sortable) {
        this.sortable.destroy();
        this.sortable = null;
      }
      if (this.task) {
        this.task.destroy();
        this.task = null;
      }
      this.pdf = null;
      this.pageCount = 0;
      this.locked = false;
      this.container.classList.remove("is-busy");
      this.container.replaceChildren();
      this.show(false);
    }
  }

  /**
   * Open a file with PDF.js (for rendering or reading text).
   * Returns the PDFDocumentProxy; call `pdf.release()` when done to free
   * the worker's memory.
   */
  async function openWithPdfjs(file) {
    const pdfjsLib = await loadPdfjs();
    const data = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    const task = pdfjsTask(pdfjsLib, data);
    try {
      const pdf = await task.promise;
      pdf.release = () => task.destroy();
      return pdf;
    } catch (error) {
      task.destroy();
      if (error && error.name === "PasswordException") {
        throw new TrustPDF.passwordError();
      }
      if (error && error.name === "InvalidPDFException") {
        throw new TrustPDF.ToolError("This file could not be read as a PDF. It may be damaged, or it may not be a PDF at all.", { category: "unreadable" });
      }
      throw error;
    }
  }

  /** iPhone or iPad (an iPad calls itself a Mac, but no Mac has a touch screen). */
  function isIOS() {
    return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  }

  /**
   * The text of a page as PDF.js gives it, one line of the page per line of text, in reading
   * order. Pieces are on one line when they share a baseline, measured across the direction
   * the text runs in, so the text of a page stored sideways is not broken up.
   */
  function textInLines(content) {
    let out = "";
    let last = null;
    for (const item of content.items) {
      if (typeof item.str !== "string") continue;
      const t = item.transform;
      if (t && item.str) {
        const length = Math.hypot(t[0], t[1]) || 1;
        const here = { dx: t[0] / length, dy: t[1] / length, x: t[4], y: t[5] };
        if (last && !out.endsWith("\n")) {
          const across = Math.abs((here.y - last.y) * last.dx - (here.x - last.x) * last.dy);
          if (across > 2) out += "\n";
        }
        last = here;
      }
      out += item.str;
      if (item.hasEOL) out += "\n";
    }
    return out;
  }

  /** Render one page (1-based) to a canvas at `dpi` (72 = the page's own size). */
  async function renderPage(pdf, pageNumber, dpi, { background = "#ffffff" } = {}) {
    const page = await pdf.getPage(pageNumber);
    const viewport = page.getViewport({ scale: dpi / 72 });
    // Browsers cap canvas size; stay well below the limits (about 16k px a side, 268M px total).
    // Browsers on iPhone and iPad draw nothing at all, without an error, above 16.7M px.
    const maxSide = 10000;
    const maxPixels = isIOS() ? 16e6 : 64e6;
    const factor = Math.min(1, maxSide / Math.max(viewport.width, viewport.height), Math.sqrt(maxPixels / (viewport.width * viewport.height)));
    const vp = factor < 1 ? page.getViewport({ scale: (dpi / 72) * factor }) : viewport;

    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const size = page.getViewport({ scale: 1 });
    page.cleanup();
    return { canvas, width: size.width, height: size.height };
  }

  function canvasToBytes(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(async (blob) => {
        if (!blob) {
          reject(new TrustPDF.ToolError("The browser could not create the image. Try a lower resolution."));
          return;
        }
        resolve(new Uint8Array(await blob.arrayBuffer()));
      }, type, quality);
    });
  }

  window.TrustPDF.PagePicker = PagePicker;
  window.TrustPDF.loadPdfjs = loadPdfjs;
  window.TrustPDF.pdfjsTask = pdfjsTask;
  window.TrustPDF.openWithPdfjs = openWithPdfjs;
  window.TrustPDF.renderPage = renderPage;
  window.TrustPDF.textInLines = textInLines;
  window.TrustPDF.canvasToBytes = canvasToBytes;
})();
