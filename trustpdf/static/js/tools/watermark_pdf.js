(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  const COLORS = {
    gray: [0.45, 0.45, 0.45],
    red: [0.8, 0.1, 0.1],
    blue: [0.15, 0.3, 0.8],
    black: [0, 0, 0],
  };

  // Scripts the site's fonts (Helvetica, Noto Sans: Latin, Greek, Cyrillic) cannot draw:
  // Chinese, Japanese, Korean, Arabic, Hebrew, Thai, Indic scripts, emoji. Text with any of
  // them skips the 0.8 MB Noto download that could not help anyway.
  const NOT_IN_NOTO = /[\u0590-\u1DFF\u2E80-\uFFEF]|[\u{10000}-\u{10FFFF}]/u;
  const CANVAS_FONT = "Helvetica, Arial, sans-serif";  // the browser picks a system font for the rest

  /**
   * The watermark as real text in a PDF font: { widthAt1, heightAt(size), draw }.
   * (x, y) handed to draw is the bottom-left of the text's box.
   */
  function fontMark(font, text) {
    return {
      widthAt1: font.widthOfTextAtSize(text, 1),
      heightAt: (size) => font.heightAtSize(size, { descender: false }) * 0.7,
      prepare: async () => {},
      draw(page, { x, y, angle, size, color, opacity }) {
        T.drawTextVisual(page, text, { x, y, angle, size, font, color: PDFLib.rgb(...color), opacity });
      },
    };
  }

  /**
   * The watermark drawn by the browser with its own fonts and placed as a transparent
   * picture: for scripts no font on this site has. Any script the visitor can type
   * shows, at the cost of the text not being selectable (a watermark rarely needs it).
   */
  function pictureMark(doc, text) {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const font = (px) => `bold ${px}px ${CANVAS_FONT}`;
    ctx.font = font(100);
    const m = ctx.measureText(text);
    const left = Number.isFinite(m.actualBoundingBoxLeft) ? Math.max(0, m.actualBoundingBoxLeft) / 100 : 0;
    const inkRight = Number.isFinite(m.actualBoundingBoxRight) ? m.actualBoundingBoxRight / 100 : m.width / 100;
    const ascent = Number.isFinite(m.actualBoundingBoxAscent) ? m.actualBoundingBoxAscent / 100 : 0.9;
    const descent = Number.isFinite(m.actualBoundingBoxDescent) ? Math.max(0, m.actualBoundingBoxDescent) / 100 : 0.25;
    const widthAt1 = Math.max(left + inkRight, m.width / 100, 0.01);
    const heightAt1 = Math.max(ascent + descent, 0.01);
    const pad = 0.04;  // keeps anti-aliased edges inside the picture
    let image = null;
    let rendered = null;
    return {
      widthAt1,
      heightAt: (size) => heightAt1 * size,
      /** Render once, sharp enough for the largest size used (about 300 DPI). */
      async prepare(maxSize, color) {
        let px = Math.max(48, maxSize * 4);
        px = Math.min(px, 8000 / (widthAt1 + 2 * pad), 4000 / (heightAt1 + 2 * pad));
        canvas.width = Math.ceil((widthAt1 + 2 * pad) * px);
        canvas.height = Math.ceil((heightAt1 + 2 * pad) * px);
        ctx.font = font(px);
        ctx.textBaseline = "alphabetic";
        ctx.fillStyle = `rgb(${color.map((c) => Math.round(c * 255)).join(",")})`;
        ctx.fillText(text, (pad + left) * px, (pad + ascent) * px);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!blob) throw new Error("The watermark could not be drawn.");
        image = await doc.embedPng(await blob.arrayBuffer());
        rendered = { w: canvas.width / px, h: canvas.height / px };
        canvas.width = canvas.height = 0;  // free the memory
      },
      draw(page, { x, y, angle, size, opacity }) {
        // The picture has a margin of `pad` around the text box: start that much earlier.
        const rad = (angle * Math.PI) / 180;
        const d = pad * size;
        const px = x - Math.cos(rad) * d + Math.sin(rad) * d;
        const py = y - Math.sin(rad) * d - Math.cos(rad) * d;
        T.drawImageVisual(page, image, { x: px, y: py, angle, width: rendered.w * size, height: rendered.h * size, opacity });
      },
    };
  }

  async function makeMark(doc, text) {
    if (!NOT_IN_NOTO.test(text)) {
      try {
        return fontMark(await T.textFont(doc, text, { bold: true }), text);
      } catch (error) {
        // A character Noto Sans lacks: draw it as a picture instead of refusing.
        if (!(error && error.friendly && error.category === "input")) throw error;
      }
    }
    return pictureMark(doc, text);
  }

  function syncOpacityLabel() {
    $("opacityValue").textContent = `${$("wmOpacity").value}%`;
  }
  $("wmOpacity").addEventListener("input", syncOpacityLabel);
  syncOpacityLabel();

  const handler = T.initTool({
    files: {
      multiple: false,
      accept: "pdf",
      async onChange(files) {
        if (!files.length) return;
        T.busy("Reading PDF…");
        try {
          const doc = await T.loadPdf(files[0]);
          const n = doc.getPageCount();
          if (handler.getSingleFile() === files[0]) handler.setInfo(`${n} page${n === 1 ? "" : "s"}`);
        } finally {
          T.idle();
        }
      },
    },
    busyText: "Adding watermark…",
    reset() {
      $("wmText").value = "CONFIDENTIAL";
      $("wmLayout").value = "diagonal";
      $("wmSize").value = "auto";
      $("wmColor").value = "gray";
      $("wmOpacity").value = "25";
      $("pages").value = "";
      syncOpacityLabel();
    },

    async process() {
      const file = handler.getSingleFile();
      if (!file) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });
      const text = $("wmText").value.replace(/\s+/g, " ").trim();
      if (!text) throw new T.ToolError("Please type the watermark text.", { category: "options" });
      if (text.length > 100) throw new T.ToolError("Please keep the watermark under 100 characters.");

      const doc = await T.loadPdf(file);

      const pages = doc.getPages();
      const total = pages.length;
      const input = $("pages").value.trim();
      const targets = input ? T.parsePageRanges(input, total) : pages.map((_, i) => i + 1);
      if (!targets.length) throw new T.ToolError("Please choose which pages to watermark, or leave the field empty for all pages.", { category: "pages" });

      const mark = await makeMark(doc, text);
      handler.lock();

      const layout = $("wmLayout").value;
      const color = COLORS[$("wmColor").value] || COLORS.gray;
      const opacity = Math.min(1, Math.max(0.05, Number($("wmOpacity").value) / 100));
      const sizeChoice = $("wmSize").value;

      const plan = targets.map((n) => {
        const page = pages[n - 1];
        const { width, height } = T.visualSize(page);
        const angle = layout === "diagonal" ? (Math.atan2(height, width) * 180) / Math.PI : 0;
        // "auto" fills about 70% of the line the text runs along.
        const span = layout === "diagonal" ? Math.hypot(width, height) : width;
        const size = Math.max(8, Math.min(sizeChoice === "auto" ? (span * 0.7) / mark.widthAt1 : Number(sizeChoice), 200));
        return { page, width, height, angle, size };
      });
      await mark.prepare(Math.max(...plan.map((p) => p.size)), color);

      for (const { page, width, height, angle, size } of plan) {
        const rad = (angle * Math.PI) / 180;
        const textWidth = mark.widthAt1 * size;
        const boxHeight = mark.heightAt(size);
        const cx = width / 2;
        let cy = height / 2;
        if (layout === "top") cy = height - Math.max(30, height * 0.06) - boxHeight / 2;
        if (layout === "bottom") cy = Math.max(30, height * 0.06) + boxHeight / 2;

        // Move from the centre to the bottom-left of the text box along the text direction.
        const x = cx - Math.cos(rad) * (textWidth / 2) + Math.sin(rad) * (boxHeight / 2);
        const y = cy - Math.sin(rad) * (textWidth / 2) - Math.cos(rad) * (boxHeight / 2);

        mark.draw(page, { x, y, angle, size, color, opacity });
      }
      doc.setModificationDate(new Date());

      const bytes = await doc.save();
      T.finish(bytes, T.makeFilename(file.name, "watermarked"), {
        note: `Added “${text}” to ${targets.length} of ${total} page${total === 1 ? "" : "s"}.`,
      });
    },
  });
})();
