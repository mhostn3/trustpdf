(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  const MM = 72 / 25.4;
  const SIZES = {
    a4: [210 * MM, 297 * MM],
    letter: [8.5 * 72, 11 * 72],
  };

  // "Smaller file": the longest side an image keeps. 2000 px prints an A4 page at about
  // 170 DPI, plenty for documents, and makes a phone photo roughly a tenth of its size.
  const REDUCED_SIDE = 2000;
  const REDUCED_QUALITY = 0.82;
  // Formats that are not JPG or PNG are redrawn; photos among them are saved at this quality.
  const CONVERT_QUALITY = 0.92;
  // iPhones refuse a canvas above about 16.7 million pixels; stay under it everywhere.
  const MAX_CANVAS_PIXELS = 16e6;

  const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to));

  /** What the bytes are, whatever the file is called. */
  function sniff(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpeg";
    if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === "PNG") return "png";
    if (ascii(bytes, 0, 3) === "GIF") return "gif";
    if (ascii(bytes, 0, 2) === "BM") return "bmp";
    if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return ascii(bytes, 12, 16) === "VP8L" ? "webp-lossless" : "webp";
    if (ascii(bytes, 4, 8) === "ftyp") return /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(ascii(bytes, 8, 12)) ? "heic" : "avif";
    return "unknown";
  }

  /** Formats that keep every pixel: they stay lossless (PNG) inside the PDF. */
  const LOSSLESS = new Set(["png", "gif", "bmp", "webp-lossless"]);

  /** The picture as the browser shows it (EXIF turn applied), or null when the browser cannot read it. */
  async function decode(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img.naturalWidth && img.naturalHeight ? img : null;
    } catch (_) {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** Redraw a decoded picture, at most `maxSide` on its longest side, as PNG or JPG bytes. */
  async function redraw(img, { maxSide, lossless, quality }) {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    const scale = Math.min(1, maxSide ? maxSide / Math.max(w, h) : 1, Math.sqrt(MAX_CANVAS_PIXELS / (w * h)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d");
    if (!lossless) {
      // JPG has no transparency: see-through areas become white, like paper.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, lossless ? "image/png" : "image/jpeg", quality));
    canvas.width = canvas.height = 0; // free the memory right away
    if (!blob) throw new T.ToolError("The browser could not process one of the images. It may be too large for this device.", { category: "memory" });
    return new Uint8Array(await blob.arrayBuffer());
  }

  function unreadable(file, kind) {
    if (kind === "heic") {
      return new T.ToolError(`${file.name} is a HEIC photo, which this browser cannot open. Safari on a Mac or iPhone can; in other browsers, export the photo as JPG first, or remove it from the list.`, { category: "unreadable" });
    }
    return new T.ToolError(`${file.name} could not be read as an image. Remove it from the list, or save it as JPG or PNG first.`, { category: "unreadable" });
  }

  /**
   * Embed one file; returns { image, orientation } (orientation is the EXIF value, 1 = upright).
   * JPG and PNG files go in as they are. Other formats, and with `reduce` any image larger
   * than REDUCED_SIDE, are redrawn by the browser, which also leaves their hidden data behind.
   */
  async function embed(doc, file, reduce) {
    const original = new Uint8Array(await file.arrayBuffer());
    const kind = sniff(original);
    const direct = kind === "jpeg" || kind === "png";

    if (reduce || !direct) {
      const img = await decode(file);
      if (!img && !direct) throw unreadable(file, kind);
      if (img && (!direct || Math.max(img.naturalWidth, img.naturalHeight) > REDUCED_SIDE)) {
        const lossless = LOSSLESS.has(kind);
        const bytes = await redraw(img, {
          maxSide: reduce ? REDUCED_SIDE : 0,
          lossless,
          quality: reduce ? REDUCED_QUALITY : CONVERT_QUALITY,
        });
        return { image: lossless ? await doc.embedPng(bytes) : await doc.embedJpg(bytes), orientation: 1 };
      }
    }

    const jpeg = kind === "jpeg" ? T.metadata.cleanJpeg(original) : null;
    // Not a JPEG we can follow to its picture data: when the browser cannot show it either, the
    // photo is cut off or damaged, and would only give an empty page.
    if (kind === "jpeg" && !jpeg && !(await decode(file))) throw unreadable(file, kind);
    const bytes = jpeg ? jpeg.bytes : original;
    const orientation = jpeg ? jpeg.orientation : 1;
    try {
      return { image: kind === "jpeg" ? await doc.embedJpg(bytes) : await doc.embedPng(bytes), orientation };
    } catch (error) {
      // The cleaned copy is not readable: try the file as it is, then let the browser redraw it.
      try {
        return { image: kind === "jpeg" ? await doc.embedJpg(original) : await doc.embedPng(original), orientation: 1 };
      } catch (_) { /* fall through */ }
      const img = await decode(file);
      if (!img) throw unreadable(file, kind);
      const lossless = LOSSLESS.has(kind);
      const redrawn = await redraw(img, { maxSide: 0, lossless, quality: CONVERT_QUALITY });
      return { image: lossless ? await doc.embedPng(redrawn) : await doc.embedJpg(redrawn), orientation: 1 };
    }
  }

  /**
   * Draw `image` into the box (x, y, w, h) the way its EXIF orientation says it
   * should be seen. A phone held upright stores the picture lying on its side
   * plus a note to turn it; browsers follow the note, PDF readers need it done.
   */
  function drawOriented(page, image, orientation, { x, y, w, h }) {
    // [a b c d e f] maps the image's unit square into the box.
    const matrix = {
      1: [w, 0, 0, h, x, y],
      2: [-w, 0, 0, h, x + w, y],
      3: [-w, 0, 0, -h, x + w, y + h],
      4: [w, 0, 0, -h, x, y + h],
      5: [0, -h, -w, 0, x + w, y + h],
      6: [0, -h, w, 0, x, y + h],
      7: [0, h, w, 0, x, y],
      8: [0, h, -w, 0, x + w, y],
    }[orientation];
    const name = page.node.newXObject("Image", image.ref);
    page.pushOperators(
      PDFLib.pushGraphicsState(),
      PDFLib.concatTransformationMatrix(...matrix),
      PDFLib.drawObject(name),
      PDFLib.popGraphicsState(),
    );
  }

  function addImagePage(doc, image, orientation, sizeMode, margin) {
    // Width and height as the picture is seen: orientations 5-8 lie on their side.
    const turned = orientation >= 5;
    const iw = turned ? image.height : image.width;
    const ih = turned ? image.width : image.height;

    if (sizeMode === "image") {
      // PDF readers do not open pages over 14400 points (200 inches): a very long
      // screenshot keeps all its pixels on a page drawn to a smaller scale.
      const fit = Math.min(1, (14400 - 2 * margin) / Math.max(iw, ih));
      const page = doc.addPage([iw * fit + 2 * margin, ih * fit + 2 * margin]);
      drawOriented(page, image, orientation, { x: margin, y: margin, w: iw * fit, h: ih * fit });
      return;
    }
    let [w, h] = SIZES[sizeMode];
    if (iw > ih && w < h) [w, h] = [h, w];
    const page = doc.addPage([w, h]);
    const scale = Math.min((w - 2 * margin) / iw, (h - 2 * margin) / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    drawOriented(page, image, orientation, { x: (w - dw) / 2, y: (h - dh) / 2, w: dw, h: dh });
  }

  const handler = T.initTool({
    files: { multiple: true, sortable: true, accept: "image", fileListId: "fileList", totalSizeId: "totalSize" },
    busyText: "Creating PDF…",
    reset() {
      $("pageSize").value = "image";
      $("pageMargin").value = "0";
      $("imageQuality").value = "original";
      $("pdfOutput").value = "one";
    },

    async process() {
      const files = handler.getFiles();
      if (!files.length) throw new T.ToolError("Please add at least one image.", { category: "no-file" });

      handler.lock();

      const sizeMode = $("pageSize").value;
      const margin = Number($("pageMargin").value) * MM;
      const reduce = $("imageQuality").value === "reduce";
      const separate = $("pdfOutput").value === "each" && files.length > 1;

      const zip = separate ? new T.Zip() : null;
      const names = new Set();
      let doc = separate ? null : await T.createPdf();

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        T.busy(`${separate ? "Converting" : "Adding"} image ${i + 1} of ${files.length}: ${file.name}`);
        await T.nextFrame();
        try {
          if (separate) doc = await T.createPdf();
          const { image, orientation } = await embed(doc, file, reduce);
          addImagePage(doc, image, orientation, sizeMode, margin);
          if (separate) {
            // Two images with the same name (IMG_1.jpg and IMG_1.png) get "IMG_1 (2).pdf".
            const base = T.makeFilename(file.name, "").slice(0, -4);
            let name = base;
            for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base} (${n})`;
            names.add(name.toLowerCase());
            zip.add(`${name}.pdf`, await doc.save());
          }
        } finally {
          T.idle();
        }
      }

      if (separate) {
        T.finish(zip.build(), `${files.length}-images-as-pdf.zip`, {
          type: "application/zip",
          note: `Created ${files.length} PDFs, one for each image, packed in a ZIP file.`,
        });
        return;
      }
      const bytes = await doc.save();
      T.finish(bytes, T.makeFilename(files.length === 1 ? files[0].name : "images", files.length === 1 ? "" : `${files.length}-images`), {
        note: `Created a PDF with ${files.length} page${files.length === 1 ? "" : "s"}.`,
      });
    },
  });
})();
