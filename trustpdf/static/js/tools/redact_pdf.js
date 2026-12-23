/*
  Redact PDF: black boxes are burned into an image of each marked page, so
  the text, images and layers under them are not in the saved file at all.
  Unmarked pages are copied as they are (or rasterised too, if the user asks).
*/
(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;
  const MIN = 3; // smallest box side in points; smaller drags are treated as clicks

  const preview = new T.PagePreview({ canvas: "previewCanvas", overlay: "previewOverlay" });
  const overlay = $("previewOverlay");
  let pdf = null; // PDF.js document
  let pageCount = 0;
  let locked = false;
  // page number -> [{ x, y, w, h }] in visual points, origin bottom-left
  let boxes = new Map();

  T.lockables.push({ lock() { locked = true; }, unlock() { locked = false; } });

  /* ---------------- boxes ---------------- */

  function pageBoxes(n) {
    if (!boxes.has(n)) boxes.set(n, []);
    return boxes.get(n);
  }

  function markedPages() {
    return [...boxes.keys()].filter((n) => boxes.get(n).length).sort((a, b) => a - b);
  }

  function addBox(n, box) {
    const list = pageBoxes(n);
    const same = list.some((b) => Math.abs(b.x - box.x) < 0.5 && Math.abs(b.y - box.y) < 0.5 && Math.abs(b.w - box.w) < 0.5 && Math.abs(b.h - box.h) < 0.5);
    if (!same) list.push(box);
    return !same;
  }

  function updateInfo() {
    const pages = markedPages();
    const count = pages.reduce((sum, n) => sum + boxes.get(n).length, 0);
    $("redactInfo").textContent = count
      ? `${count} area${count === 1 ? "" : "s"} marked on ${pages.length === 1 ? "page" : "pages"} ${T.formatPageRanges(pages)}.`
      : "Nothing marked yet.";
  }

  function renderBoxes() {
    overlay.querySelectorAll(".redact-box").forEach((el) => el.remove());
    if (!preview.width) return;
    pageBoxes(preview.pageNumber).forEach((box, i) => {
      const el = document.createElement("div");
      el.className = "redact-box";
      const css = preview.toCss(box.x, box.y + box.h);
      el.style.left = `${css.left}px`;
      el.style.top = `${css.top}px`;
      el.style.width = `${box.w * preview.scale}px`;
      el.style.height = `${box.h * preview.scale}px`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "redact-remove";
      remove.dataset.index = String(i);
      remove.setAttribute("aria-label", "Remove this box");
      remove.textContent = "×";
      el.appendChild(remove);
      overlay.appendChild(el);
    });
    updateInfo();
  }

  /* ---------------- drawing ---------------- */

  let drag = null;
  let draft = null;

  overlay.addEventListener("pointerdown", (e) => {
    if (!preview.width || locked) return;
    e.preventDefault();
    if (e.target.classList.contains("redact-remove")) {
      pageBoxes(preview.pageNumber).splice(Number(e.target.dataset.index), 1);
      renderBoxes();
      return;
    }
    overlay.setPointerCapture(e.pointerId);
    drag = { origin: preview.toPoint(e.clientX, e.clientY) };
    draft = document.createElement("div");
    draft.className = "redact-box redact-draft";
    overlay.appendChild(draft);
  });

  function dragRect(e) {
    const p = preview.toPoint(e.clientX, e.clientY);
    const o = drag.origin;
    return { x: Math.min(o.x, p.x), y: Math.min(o.y, p.y), w: Math.abs(p.x - o.x), h: Math.abs(p.y - o.y) };
  }

  overlay.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const r = dragRect(e);
    const css = preview.toCss(r.x, r.y + r.h);
    draft.style.left = `${css.left}px`;
    draft.style.top = `${css.top}px`;
    draft.style.width = `${r.w * preview.scale}px`;
    draft.style.height = `${r.h * preview.scale}px`;
  });

  function endDrag(e, keep) {
    if (!drag) return;
    const r = dragRect(e);
    drag = null;
    if (draft) { draft.remove(); draft = null; }
    if (keep && r.w >= MIN && r.h >= MIN) addBox(preview.pageNumber, r);
    renderBoxes();
  }
  overlay.addEventListener("pointerup", (e) => endDrag(e, true));
  overlay.addEventListener("pointercancel", (e) => endDrag(e, false));

  /* ---------------- find text ---------------- */

  const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
  const PHONE = /(?:\+|\b00)?\(?\d[\d ().\/-]{5,}\d/g;
  const DATE = /^\d{1,4}[./-]\d{1,2}[./-]\d{1,4}$/;

  function isPhone(text) {
    const digits = text.replace(/\D/g, "").length;
    return digits >= 7 && digits <= 15 && !DATE.test(text.trim());
  }

  /**
   * How wide each character of the page's fonts is: font id -> Map(character -> width as a
   * part of the font size), read from the drawing operations PDF.js prepares.
   */
  async function glyphWidths(page) {
    const { OPS } = await T.loadPdfjs();
    const fonts = new Map();
    const list = await page.getOperatorList();
    let widths = null;
    const stack = [];
    list.fnArray.forEach((fn, i) => {
      const args = list.argsArray[i];
      if (fn === OPS.save) stack.push(widths);
      else if (fn === OPS.restore) widths = stack.pop() || widths;
      else if (fn === OPS.setFont) {
        if (!fonts.has(args[0])) fonts.set(args[0], new Map());
        widths = fonts.get(args[0]);
      } else if (fn === OPS.showText && widths && args && Array.isArray(args[0])) {
        for (const glyph of args[0]) {
          if (!glyph || !glyph.unicode || !(glyph.width > 0)) continue;
          const chars = [...glyph.unicode]; // a ligature stands for several letters
          chars.forEach((ch) => { if (!widths.has(ch)) widths.set(ch, glyph.width / 1000 / chars.length); });
        }
      }
    });
    return fonts;
  }

  /**
   * Where characters [from, to) of a text item start and end, measured along the line. PDF.js
   * only gives the width of the whole item. An "i" is a third of a "w", so counting characters
   * would leave letters showing beside the box. What the letters do not account for is either
   * spread over all characters or, in justified text, over the spaces: cover both readings.
   */
  function itemSpan(item, from, to, widths) {
    const size = Math.hypot(item.transform[0], item.transform[1]) || 1;
    const known = widths && widths.get(item.fontName);
    const chars = item.str.split("");
    const own = chars.map((ch) => (known && known.get(ch.normalize("NFKC"))) || (known && known.get(ch)) || (/\s/.test(ch) ? 0.28 : 0.55));
    const sum = (list, end) => list.slice(0, end).reduce((n, w) => n + w, 0);
    const scale = item.width / (sum(own) || 1);
    const spaces = chars.filter((ch) => /\s/.test(ch)).length;
    const extra = item.width - sum(own) * size;
    const readings = [own.map((w) => w * scale)];
    if (spaces && extra > 0) readings.push(own.map((w, i) => w * size + (/\s/.test(chars[i]) ? extra / spaces : 0)));
    return [Math.min(...readings.map((r) => sum(r, from))), Math.max(...readings.map((r) => sum(r, to)))];
  }

  /** Bounding box (visual points, origin bottom-left) of characters [from, to) of a text item. */
  function itemBox(item, from, to, viewport, widths) {
    const [a, b, c, d, e, f] = item.transform;
    const len = item.str.length || 1;
    const dirLen = Math.hypot(a, b) || 1;
    const upLen = Math.hypot(c, d) || 1;
    const dir = [a / dirLen, b / dirLen];
    const fontH = item.height || upLen;
    const up = [(c / upLen) * fontH, (d / upLen) * fontH];
    // Kerning can still shift a letter a little, so pad by a fraction of a
    // character: covering a little too much is the safe side.
    const pad = 0.35 * (item.width / len);
    const [start, end] = itemSpan(item, from, to, widths);
    const s = Math.max(0, start - pad);
    const t = Math.min(item.width, end + pad);
    const pts = [];
    for (const along of [s, t]) {
      for (const k of [-0.3, 1.05]) {
        const x = e + dir[0] * along + up[0] * k;
        const y = f + dir[1] * along + up[1] * k;
        const [vx, vy] = viewport.convertToViewportPoint(x, y);
        pts.push([vx, viewport.height - vy]);
      }
    }
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const x = Math.min(...xs) - 0.5;
    const y = Math.min(...ys) - 0.5;
    return { x, y, w: Math.max(...xs) - x + 0.5, h: Math.max(...ys) - y + 0.5 };
  }

  /**
   * The page's text as lines to search in: [{ text, pieces: [{ item, start }] }]. A PDF cuts a
   * line wherever the font or the spacing changes, so "John Smith" is often two pieces and
   * a search piece by piece would say it is not there. Pieces that touch are joined as they
   * are; a visible gap becomes a space, a wide one (the next column) ends the line.
   */
  function searchLines(content) {
    const lines = [];
    let line = null;
    let last = null;
    for (const item of content.items) {
      if (!item.str || !item.width) {
        // PDF.js gives a gap between two pieces as an item of its own: a space without a width.
        if (line && item.str && !line.text.endsWith(" ")) line.text += " ";
        if (item.hasEOL) line = null;
        continue;
      }
      const [a, b, , , x, y] = item.transform;
      const length = Math.hypot(a, b) || 1;
      const dx = a / length;
      const dy = b / length;
      const size = item.height || length;
      let gap = 0;
      if (line && last) {
        const along = (x - last.x) * last.dx + (y - last.y) * last.dy;
        const across = Math.abs((y - last.y) * last.dx - (x - last.x) * last.dy);
        gap = along - last.width;
        const turned = dx * last.dx + dy * last.dy < 0.99;
        if (turned || across > size * 0.5 || gap > size * 3 || gap < -size) line = null;
      }
      if (!line) {
        line = { text: "", pieces: [] };
        lines.push(line);
      } else if (gap > size * 0.15 && !/\s$/.test(line.text) && !/^\s/.test(item.str)) {
        line.text += " ";
      }
      line.pieces.push({ item, start: line.text.length });
      line.text += item.str;
      last = { x, y, dx, dy, width: item.width };
      if (item.hasEOL) line = null;
    }
    return lines;
  }

  async function findAndMark(makePattern, accept = () => true, label) {
    if (!pdf) {
      T.messages.warn("Please select a PDF file first.");
      return;
    }
    if (locked) {
      // The file is made (or being made): boxes added now would show here but not be in it.
      T.messages.warn("The redacted file is already made, so new marks would not be in it. Click “Start again” to mark more.");
      return;
    }
    T.messages.clear();
    let found = 0;
    const pagesHit = new Set();
    T.busy("Searching…");
    try {
      for (let n = 1; n <= pageCount; n++) {
        const page = await pdf.getPage(n);
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        let widths = null;
        for (const line of searchLines(content)) {
          const re = makePattern();
          let m;
          while ((m = re.exec(line.text)) !== null) {
            if (!m[0].length) { re.lastIndex++; continue; }
            if (!accept(m[0])) continue;
            if (!widths) widths = await glyphWidths(page);
            const from = m.index;
            const to = from + m[0].length;
            let fresh = false;
            for (const { item, start } of line.pieces) {
              const end = start + item.str.length;
              if (end <= from || start >= to) continue;
              if (addBox(n, itemBox(item, Math.max(from, start) - start, Math.min(to, end) - start, viewport, widths))) fresh = true;
            }
            if (fresh) found++;
            pagesHit.add(n);
          }
        }
        page.cleanup();
      }
    } finally {
      T.idle();
    }
    renderBoxes();
    if (pagesHit.size) {
      T.messages.info(`Marked ${found} new match${found === 1 ? "" : "es"} for ${label} on ${pagesHit.size === 1 ? "page" : "pages"} ${T.formatPageRanges([...pagesHit].sort((a, b) => a - b))}. Check every page before saving.`);
    } else {
      T.messages.info(`No ${label} found in the PDF's text. Scanned pages have no text layer, so draw boxes by hand there.`);
    }
  }

  function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  $("findBtn").addEventListener("click", () => {
    const text = $("findText").value.trim();
    if (!text) {
      T.messages.warn("Type the text you want to find first.");
      return;
    }
    const pattern = escapeRegExp(text).replace(/\s+/g, "\\s+");
    findAndMark(() => new RegExp(pattern, "gi"), undefined, `“${text}”`);
  });
  $("findText").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("findBtn").click(); }
  });
  $("findEmailsBtn").addEventListener("click", () => findAndMark(() => new RegExp(EMAIL.source, "gi"), undefined, "email addresses"));
  $("findPhonesBtn").addEventListener("click", () => findAndMark(() => new RegExp(PHONE.source, "g"), isPhone, "phone numbers"));

  $("clearPageBtn").addEventListener("click", () => {
    if (locked) return;
    boxes.delete(preview.pageNumber);
    renderBoxes();
  });
  $("clearAllBtn").addEventListener("click", () => {
    if (locked) return;
    boxes = new Map();
    renderBoxes();
  });

  /* ---------------- preview ---------------- */

  async function showPage(n) {
    T.busy("Rendering preview…");
    try {
      await preview.show(pdf, n);
      $("previewPageLabel").textContent = `Page ${n} of ${pageCount}`;
      renderBoxes();
    } finally {
      T.idle();
    }
  }
  $("prevPageBtn").addEventListener("click", () => { if (pdf && preview.pageNumber > 1) showPage(preview.pageNumber - 1); });
  $("nextPageBtn").addEventListener("click", () => { if (pdf && preview.pageNumber < pageCount) showPage(preview.pageNumber + 1); });

  /* ---------------- building the redacted file ---------------- */

  const N = (name) => PDFLib.PDFName.of(name);

  /**
   * Copying a page also copies everything it refers to. Drop the references
   * that can point at other pages (link targets, annotation parents, article
   * beads), so a redacted page can never come along with a kept one.
   */
  function detachPage(page) {
    const node = page.node;
    node.delete(N("B"));
    const annots = node.lookup(N("Annots"));
    if (!(annots instanceof PDFLib.PDFArray)) return;
    for (let i = 0; i < annots.size(); i++) {
      const annot = annots.lookup(i);
      if (!(annot instanceof PDFLib.PDFDict)) continue;
      TrustPDFPageCopy.detachWidget(annot);
      ["P", "Popup", "IRT", "Dest"].forEach((key) => annot.delete(N(key)));
      const action = annot.lookup(N("A"));
      const kind = action instanceof PDFLib.PDFDict ? action.lookup(N("S")) : null;
      if (action && kind !== N("URI")) annot.delete(N("A"));
    }
  }

  const handler = T.initTool({
    files: {
      multiple: false,
      accept: "pdf",
      async onChange(files) {
        if (pdf) { pdf.release(); pdf = null; }
        boxes = new Map();
        $("previewWrapper").classList.add("d-none");
        $("redactInfo").textContent = "";
        if (!files.length) return;
        T.busy("Loading preview…");
        try {
          const opened = await T.openWithPdfjs(files[0]);
          // Another file may have been chosen while this one was loading.
          if (handler.getSingleFile() !== files[0]) { opened.release(); return; }
          try {
            await T.requireEditable(opened);
          } catch (error) {
            opened.release();
            throw error;
          }
          pdf = opened;
          pageCount = pdf.numPages;
          handler.setInfo(`${pageCount} page${pageCount === 1 ? "" : "s"}`);
          $("previewWrapper").classList.remove("d-none");
        } finally {
          T.idle();
        }
        await showPage(1);
      },
    },
    busyText: "Redacting…",
    reset() {
      if (pdf) { pdf.release(); pdf = null; }
      boxes = new Map();
      pageCount = 0;
      locked = false;
      $("previewWrapper").classList.add("d-none");
      $("findText").value = "";
      $("redactDpi").value = "200";
      $("redactAll").checked = false;
      $("redactInfo").textContent = "";
    },

    async process() {
      const file = handler.getSingleFile();
      if (!file || !pdf) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });
      const everyPage = $("redactAll").checked;
      const marked = new Set(markedPages());
      if (!marked.size && !everyPage) {
        throw new T.ToolError("Nothing is marked yet. Drag a box over what you want to hide, or use “Find and mark”.", { category: "options" });
      }

      handler.lock();
      locked = true;
      const dpi = Number($("redactDpi").value) || 200;
      // Kept pages whose resources cannot be separated safely are rebuilt as images too.
      const unsafe = new Set();
      const rasterise = (n) => everyPage || marked.has(n) || unsafe.has(n);
      let keep = [];
      for (let n = 1; n <= pageCount; n++) if (!rasterise(n)) keep.push(n);

      const out = await T.createPdf();
      let copied = [];
      if (keep.length) {
        const src = await T.loadPdf(file);
        const srcPages = src.getPages();
        // Kept pages get resources of their own, so the forms and images of the
        // redacted pages cannot come along through a shared resource dictionary.
        TrustPDFPageCopy.prepare(src, keep.map((n) => n - 1)).forEach((i) => unsafe.add(i + 1));
        keep = keep.filter((n) => !unsafe.has(n));
        keep.forEach((n) => detachPage(srcPages[n - 1]));
        copied = await out.copyPages(src, keep.map((n) => n - 1));
      }

      let k = 0;
      for (let n = 1; n <= pageCount; n++) {
        if (!rasterise(n)) {
          out.addPage(copied[k++]);
          continue;
        }
        T.busy(`Redacting page ${n} of ${pageCount}…`);
        await T.nextFrame();
        try {
          const { canvas, width, height } = await T.renderPage(pdf, n, dpi);
          const ctx = canvas.getContext("2d");
          const sx = canvas.width / width;
          const sy = canvas.height / height;
          ctx.fillStyle = "#000";
          (boxes.get(n) || []).forEach((b) => {
            ctx.fillRect(Math.floor(b.x * sx), Math.floor((height - b.y - b.h) * sy), Math.ceil(b.w * sx) + 1, Math.ceil(b.h * sy) + 1);
          });
          const jpg = await out.embedJpg(await T.canvasToBytes(canvas, "image/jpeg", 0.92));
          canvas.width = canvas.height = 0;
          const page = out.addPage([width, height]);
          page.drawImage(jpg, { x: 0, y: 0, width, height });
        } finally {
          T.idle();
        }
      }

      TrustPDFPageCopy.clean(out); // stray pages and anything only they referred to
      const bytes = await out.save();
      const count = everyPage ? pageCount : marked.size + unsafe.size;
      const areas = [...marked].reduce((sum, n) => sum + boxes.get(n).length, 0);
      const rebuilt = `${count} page${count === 1 ? " was" : "s were"} rebuilt as image${count === 1 ? "" : "s"}`;
      T.finish(bytes, T.makeFilename(file.name, "redacted"), {
        note: `${areas ? `Blacked out ${areas} area${areas === 1 ? "" : "s"}; ` : ""}${rebuilt}. Open the file and check every page before you share it.`,
      });
    },
  });
})();
