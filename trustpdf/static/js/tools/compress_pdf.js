(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  const LEVELS = {
    // Photos and scans inside the file are stored smaller; text, links and forms stay.
    balanced: { images: { dpi: 150, quality: 0.72 } },
    // Rebuild the file structure only: nothing visible changes.
    lossless: null,
    // Pages become JPEG images. Text is no longer selectable.
    strong: { dpi: 150, quality: 0.65 },
    extreme: { dpi: 100, quality: 0.45 },
  };
  const DEFAULT_LEVEL = "balanced";

  const HELP = {
    balanced: "Stores the photos and scans inside the PDF smaller (150 DPI is kept, sharp on screen and in print). Text stays selectable and searchable, and links and form fields keep working.",
    lossless: "Rewrites the PDF structure more compactly. Text, links and quality stay exactly the same. Savings depend on how the file was made.",
    pages: "Turns every page into a compressed image. Smallest result for scans and photo-heavy PDFs, but text will no longer be selectable or searchable, and links and form fields are dropped.",
  };

  function describeLevel() {
    const level = $("compressLevel").value;
    $("levelHelp").textContent = HELP[level] || HELP.pages;
  }
  $("compressLevel").addEventListener("change", describeLevel);
  describeLevel();

  /** Runs in a worker, so the page stays responsive with big files. */
  async function lossless(file) {
    const buffer = await file.arrayBuffer();
    return (await T.runInWorker("compress", { buffer }, { transfer: [buffer] })).bytes;
  }

  /* --------------------------------------------------------------- */
  /*  Balanced: recompress the images, leave everything else alone     */
  /* --------------------------------------------------------------- */

  const MAX_CANVAS_PIXELS = 16000000;   // iOS Safari refuses larger canvases
  const MIN_SIDE = 64;                  // icons and rules are not worth touching
  const MIN_FLATE_PIXELS = 90000;       // small lossless pictures are logos and diagrams: keep them crisp
  const WORTH_IT = 0.85;                // replace a picture only when it gets at least 15% smaller

  /**
   * A JPEG ready for the browser to decode exactly as a PDF reader shows it:
   * a reader ignores the EXIF orientation and any colour profile inside the
   * JPEG, so both are taken out. Returns null for a file that is not a plain
   * 1 or 3 channel JPEG (CMYK pictures are left as they are).
   */
  function plainJpeg(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    const parts = [bytes.subarray(0, 2)];
    let channels = 0;
    let at = 2;
    for (;;) {
      if (at + 4 > bytes.length || bytes[at] !== 0xff) return null;
      while (bytes[at + 1] === 0xff) at += 1;
      const marker = bytes[at + 1];
      if (marker === 0xda) break;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker <= 0x01) return null;
      const length = (bytes[at + 2] << 8) | bytes[at + 3];
      if (length < 2 || at + 2 + length > bytes.length) return null;
      const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (frame) channels = bytes[at + 9];
      if (marker !== 0xe1 && marker !== 0xe2) parts.push(bytes.subarray(at, at + 2 + length));
      at += 2 + length;
    }
    if (channels !== 1 && channels !== 3) return null;
    parts.push(bytes.subarray(at));
    return { blob: new Blob(parts, { type: "image/jpeg" }), channels };
  }

  /** Channels of a colour space a browser canvas can carry unchanged, else 0. */
  function channelsOf(space, context) {
    const { PDFName, PDFArray, PDFStream, PDFNumber } = PDFLib;
    if (space instanceof PDFName) {
      const name = space.decodeText();
      return name === "DeviceRGB" ? 3 : name === "DeviceGray" ? 1 : 0;
    }
    if (!(space instanceof PDFArray) || space.size() < 2) return 0;
    const kind = context.lookup(space.get(0));
    const name = kind instanceof PDFName ? kind.decodeText() : "";
    if (name === "CalRGB") return 3;
    if (name === "CalGray") return 1;
    if (name !== "ICCBased") return 0;
    const profile = context.lookup(space.get(1));
    const n = profile instanceof PDFStream ? profile.dict.lookup(PDFName.of("N")) : null;
    const count = n instanceof PDFNumber ? n.asNumber() : 0;
    return count === 1 || count === 3 ? count : 0;
  }

  /** For each picture, the largest page it appears on: { "12 0 R": [width, height] } in points. */
  function pageSizesOfImages(doc) {
    const { PDFName, PDFDict, PDFRef, PDFStream } = PDFLib;
    const sizes = new Map();
    const walk = (resources, size, seen) => {
      if (!(resources instanceof PDFDict)) return;
      const group = resources.lookup(PDFName.of("XObject"));
      if (!(group instanceof PDFDict)) return;
      for (const [, value] of group.entries()) {
        if (!(value instanceof PDFRef) || seen.has(value.tag)) continue;
        seen.add(value.tag);
        const object = doc.context.lookup(value);
        if (!(object instanceof PDFStream)) continue;
        const subtype = object.dict.lookup(PDFName.of("Subtype"));
        const kind = subtype instanceof PDFName ? subtype.decodeText() : "";
        if (kind === "Image") {
          const old = sizes.get(value.tag);
          sizes.set(value.tag, old ? [Math.max(old[0], size[0]), Math.max(old[1], size[1])] : size);
        } else if (kind === "Form") {
          walk(object.dict.lookup(PDFName.of("Resources")), size, seen);
        }
      }
    };
    for (const page of doc.getPages()) {
      const { width, height } = page.getSize();
      try { walk(page.node.Resources(), [width, height], new Set()); } catch (_) { /* odd page: its pictures keep their size */ }
    }
    return sizes;
  }

  /** The pictures worth looking at: [{ ref, stream, filter, width, height }] */
  function findImages(doc) {
    const { PDFName, PDFArray, PDFRef, PDFRawStream, PDFNumber, PDFBool, PDFStream } = PDFLib;
    const context = doc.context;
    const name = (value) => (value instanceof PDFName ? value.decodeText() : "");
    const streams = context.enumerateIndirectObjects().filter(([, object]) =>
      object instanceof PDFRawStream && name(object.dict.lookup(PDFName.of("Subtype"))) === "Image");

    // A picture used as another picture's transparency mask must stay greyscale: never touched.
    const masks = new Set();
    for (const [, stream] of streams) {
      for (const key of ["SMask", "Mask"]) {
        const value = stream.dict.get(PDFName.of(key));
        if (value instanceof PDFRef) masks.add(value.tag);
      }
    }

    const found = [];
    for (const [ref, stream] of streams) {
      const dict = stream.dict;
      const get = (key) => dict.lookup(PDFName.of(key));
      if (masks.has(ref.tag)) continue;
      if (get("ImageMask") === PDFBool.True || get("Decode") || get("Mask") instanceof PDFArray) continue;
      const soft = get("SMask");
      if (soft instanceof PDFStream && soft.dict.has(PDFName.of("Matte"))) continue;

      let filter = get("Filter");
      if (filter instanceof PDFArray) filter = filter.size() === 1 ? context.lookup(filter.get(0)) : null;
      filter = name(filter);
      if (filter !== "DCTDecode" && filter !== "FlateDecode") continue;
      if (filter === "DCTDecode" && get("DecodeParms")) continue;

      const w = get("Width");
      const h = get("Height");
      if (!(w instanceof PDFNumber) || !(h instanceof PDFNumber)) continue;
      const width = w.asNumber();
      const height = h.asNumber();
      if (!(width >= MIN_SIDE && height >= MIN_SIDE)) continue;

      const channels = channelsOf(get("ColorSpace"), context);
      if (!channels) continue;
      if (filter === "FlateDecode") {
        const bits = get("BitsPerComponent");
        if (!(bits instanceof PDFNumber) || bits.asNumber() !== 8) continue;
        if (width * height < MIN_FLATE_PIXELS || width * height > MAX_CANVAS_PIXELS) continue;
      }
      found.push({ ref, stream, filter, width, height, channels });
    }
    return found;
  }

  /**
   * Undo the row prediction most lossless pictures are stored with (PNG filters,
   * or TIFF differencing), giving plain 8-bit samples. Null when the settings
   * do not describe this picture.
   */
  function unpredict(data, params, width, height, channels) {
    const { PDFName, PDFDict, PDFNumber } = PDFLib;
    const number = (key, fallback) => {
      const value = params instanceof PDFDict ? params.lookup(PDFName.of(key)) : null;
      return value instanceof PDFNumber ? value.asNumber() : fallback;
    };
    const predictor = number("Predictor", 1);
    if (predictor === 1) return data;
    if (number("Colors", 1) !== channels || number("BitsPerComponent", 8) !== 8 || number("Columns", 1) !== width) return null;
    const row = width * channels;
    const out = new Uint8Array(row * height);

    if (predictor === 2) {
      if (data.length < out.length) return null;
      for (let y = 0; y < height; y++) {
        const start = y * row;
        for (let x = 0; x < row; x++) {
          out[start + x] = (data[start + x] + (x >= channels ? out[start + x - channels] : 0)) & 255;
        }
      }
      return out;
    }
    if (predictor < 10 || data.length < (row + 1) * height) return null;
    for (let y = 0; y < height; y++) {
      const from = y * (row + 1);
      const type = data[from];
      const start = y * row;
      for (let x = 0; x < row; x++) {
        const raw = data[from + 1 + x];
        const left = x >= channels ? out[start + x - channels] : 0;
        const up = y ? out[start + x - row] : 0;
        const corner = y && x >= channels ? out[start + x - row - channels] : 0;
        let guess = 0;
        if (type === 1) guess = left;
        else if (type === 2) guess = up;
        else if (type === 3) guess = (left + up) >> 1;
        else if (type === 4) {
          const p = left + up - corner;
          const a = Math.abs(p - left);
          const b = Math.abs(p - up);
          const c = Math.abs(p - corner);
          guess = a <= b && a <= c ? left : b <= c ? up : corner;
        } else if (type !== 0) return null;
        out[start + x] = (raw + guess) & 255;
      }
    }
    return out;
  }

  /** Size to store a picture at so it still has `dpi` when it fills its page. */
  function targetSize(width, height, page, dpi) {
    if (!page) return [width, height];
    const fit = (pw, ph) => Math.min((pw / 72) * dpi / width, (ph / 72) * dpi / height);
    const scale = Math.min(1, Math.max(fit(page[0], page[1]), fit(page[1], page[0])));
    return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
  }

  /** Draw a picture of the PDF onto a canvas of the target size. Null when it cannot be done safely. */
  async function drawImage(image, w, h) {
    const canvas = document.createElement("canvas");
    const fill = (source) => {
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(source, 0, 0, w, h);
    };

    if (image.filter === "DCTDecode") {
      const jpeg = plainJpeg(image.stream.contents);
      // The colour space the PDF names must match what is in the JPEG, or colours would shift.
      if (!jpeg || jpeg.channels !== image.channels) return null;
      let bitmap;
      try {
        bitmap = await createImageBitmap(jpeg.blob, { resizeWidth: w, resizeHeight: h, resizeQuality: "high" });
      } catch (_) {
        if (image.width * image.height > MAX_CANVAS_PIXELS) return null;
        bitmap = await createImageBitmap(jpeg.blob);
      }
      fill(bitmap);
      if (bitmap.close) bitmap.close();
      return canvas;
    }

    let params = image.stream.dict.lookup(PDFLib.PDFName.of("DecodeParms"));
    if (params instanceof PDFLib.PDFArray) params = params.size() === 1 ? params.lookup(0) : null;
    const raw = unpredict(PDFLib.decodePDFRawStream(image.stream).decode(), params, image.width, image.height, image.channels);
    const pixels = image.width * image.height;
    if (!raw || raw.length < pixels * image.channels) return null;
    const rgba = new Uint8ClampedArray(pixels * 4);
    if (image.channels === 3) {
      for (let i = 0, o = 0; o < rgba.length; i += 3, o += 4) {
        rgba[o] = raw[i]; rgba[o + 1] = raw[i + 1]; rgba[o + 2] = raw[i + 2]; rgba[o + 3] = 255;
      }
    } else {
      for (let i = 0, o = 0; o < rgba.length; i += 1, o += 4) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = raw[i]; rgba[o + 3] = 255;
      }
    }
    const full = document.createElement("canvas");
    full.width = image.width;
    full.height = image.height;
    full.getContext("2d").putImageData(new ImageData(rgba, image.width, image.height), 0, 0);
    if (w === image.width && h === image.height) return full;
    fill(full);
    full.width = full.height = 0;
    return canvas;
  }

  async function recompressImages(file, { dpi, quality }) {
    const { PDFName, PDFNumber, PDFRawStream } = PDFLib;
    const doc = await T.loadPdf(file);
    const images = findImages(doc);
    const pages = images.length ? pageSizesOfImages(doc) : new Map();
    let changed = 0;

    for (let i = 0; i < images.length; i++) {
      const image = images[i];
      T.busy(`Compressing image ${i + 1} of ${images.length}…`);
      await T.nextFrame();
      try {
        const [w, h] = targetSize(image.width, image.height, pages.get(image.ref.tag), dpi);
        const canvas = await drawImage(image, w, h);
        if (!canvas) continue;
        const bytes = await T.canvasToBytes(canvas, "image/jpeg", quality);
        canvas.width = canvas.height = 0;
        if (bytes.length >= image.stream.contents.length * WORTH_IT) continue;

        const dict = image.stream.dict.clone(doc.context);
        dict.delete(PDFName.of("DecodeParms"));
        dict.set(PDFName.of("Filter"), PDFName.of("DCTDecode"));
        dict.set(PDFName.of("Width"), PDFNumber.of(w));
        dict.set(PDFName.of("Height"), PDFNumber.of(h));
        dict.set(PDFName.of("BitsPerComponent"), PDFNumber.of(8));
        // The browser writes a three-channel JPEG; a colour picture keeps its own colour space.
        if (image.channels !== 3) dict.set(PDFName.of("ColorSpace"), PDFName.of("DeviceRGB"));
        doc.context.assign(image.ref, PDFRawStream.of(dict, bytes));
        changed += 1;
      } catch (_) {
        // A picture the browser cannot decode stays exactly as it was.
      } finally {
        T.idle();
      }
    }
    return { bytes: await doc.save({ useObjectStreams: true }), changed };
  }

  async function rasterize(file, { dpi, quality }) {
    const pdf = await T.openWithPdfjs(file);
    try {
      const out = await T.createPdf();
      // Title, author, subject and keywords come from PDF.js, which has the file
      // open anyway; parsing it a second time with pdf-lib would double the memory.
      const { info = {} } = await pdf.getMetadata().catch(() => ({}));
      if (info.Title) out.setTitle(info.Title);
      if (info.Author) out.setAuthor(info.Author);
      if (info.Subject) out.setSubject(info.Subject);
      if (info.Keywords) out.setKeywords(String(info.Keywords).split(/[,;]\s*/).filter(Boolean));
      for (let n = 1; n <= pdf.numPages; n++) {
        T.busy(`Compressing page ${n} of ${pdf.numPages}…`);
        await T.nextFrame();
        try {
          const { canvas, width, height } = await T.renderPage(pdf, n, dpi);
          const jpg = await out.embedJpg(await T.canvasToBytes(canvas, "image/jpeg", quality));
          canvas.width = canvas.height = 0;
          const page = out.addPage([width, height]);
          page.drawImage(jpg, { x: 0, y: 0, width, height });
        } finally {
          T.idle();
        }
      }
      return out.save({ useObjectStreams: true });
    } finally {
      pdf.release();
    }
  }

  const handler = T.initTool({
    files: { multiple: false, accept: "pdf" },
    busyText: "Compressing…",
    reset() {
      $("compressLevel").value = DEFAULT_LEVEL;
      describeLevel();
    },

    async process() {
      const file = handler.getSingleFile();
      if (!file) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });

      const level = $("compressLevel").value;
      const settings = LEVELS[level];
      let bytes;
      let changed = 0;
      if (settings && settings.images) ({ bytes, changed } = await recompressImages(file, settings.images));
      else bytes = settings ? await rasterize(file, settings) : await lossless(file);

      const before = file.size;
      const after = bytes.length;
      if (after >= before * 0.98) {
        const next = {
          balanced: " Its pictures are already small. “Strong” can still shrink it, but turns the pages into images.",
          lossless: " Try “Balanced” if the file contains scans or photos.",
        };
        T.messages.warn(
          `This PDF is already well compressed (${T.formatSize(before)}); the ${level === "extreme" ? "maximum" : level} setting would not make it smaller.` +
          (next[level] || " Your original file is the best version to keep.")
        );
        return;
      }

      handler.lock();
      const saved = Math.round((1 - after / before) * 100);
      T.finish(bytes, T.makeFilename(file.name, "compressed"), {
        note: `Reduced from ${T.formatSize(before)} to ${T.formatSize(after)} (${saved}% smaller).` +
          (level === "balanced" ? " Text and links are unchanged." : ""),
      });
    },
  });
})();
