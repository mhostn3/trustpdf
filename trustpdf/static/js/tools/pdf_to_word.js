(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  /* ================= text analysis ================= */

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
      // Control characters, U+FFFE/U+FFFF and unpaired surrogates are not allowed in XML;
      // Word refuses to open a document that contains one.
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
      // (A lookbehind would say this shorter, but Safari before 16.4 cannot even load a file with one.)
      .replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, (s) => (s.length === 2 ? s : ""));
  }

  /** The name a font has in the PDF ("ABCDEF+Calibri-Bold"); PDF.js only gives an id with the text. */
  function fontNamer(page) {
    const names = new Map();
    return (id) => {
      if (!names.has(id)) {
        let name = "";
        try {
          const font = page.commonObjs.has(id) ? page.commonObjs.get(id) : null;
          if (font) name = `${font.name || ""}${font.bold || font.black ? " bold" : ""}${font.italic ? " italic" : ""}`;
        } catch (_) { /* not loaded: the text stays plain */ }
        names.set(id, name.toLowerCase());
      }
      return names.get(id);
    };
  }

  /**
   * The page's pieces of text, in the order the file has them, at the place the reader sees
   * them: points from the bottom-left corner of the page as displayed. (A page stored
   * sideways, as many landscape pages are, has its text running up the page.)
   */
  function pageRuns(content, viewport, fontName) {
    const runs = [];
    const [va, vb, vc, vd, ve, vf] = viewport.transform;
    for (const item of content.items) {
      if (typeof item.str !== "string" || !item.str.trim()) continue;
      const [, , c, d, x, y] = item.transform;
      const name = fontName(item.fontName);
      runs.push({
        text: item.str,
        x: va * x + vc * y + ve,
        y: viewport.height - (vb * x + vd * y + vf),
        size: Math.hypot(c, d) || item.height || 10,
        width: item.width || 0,
        bold: /bold|black|heavy|demi/.test(name),
        italic: /italic|oblique/.test(name),
      });
    }
    return runs;
  }

  /**
   * Split the runs of a page into columns of text, in reading order. Programs write a column
   * from top to bottom and then start the next one at the top again, while a table comes row
   * by row; so a jump back up to text standing beside what came before is a new column.
   */
  function splitColumns(runs) {
    const parts = [];
    let prev = null;
    for (const run of runs) {
      if (!prev || run.y > prev.y + prev.size * 2) parts.push([]);
      parts[parts.length - 1].push(run);
      prev = run;
    }
    const rows = (list) => new Set(list.map((r) => Math.round(r.y / 3))).size;
    const blocks = [];
    for (const part of parts) {
      const block = blocks[blocks.length - 1];
      const low = Math.min(...part.map((r) => r.y));
      const high = Math.max(...part.map((r) => r.y));
      const left = Math.min(...part.map((r) => r.x));
      const right = Math.max(...part.map((r) => r.x + r.width));
      const beside = (block || []).filter((r) => r.y >= low - 1 && r.y <= high + 1);
      const apart = beside.every((r) => r.x >= right || r.x + r.width <= left);
      if (block && !(rows(part) >= 4 && rows(beside) >= 4 && apart)) block.push(...part);
      else blocks.push([...part]);
    }
    return blocks;
  }

  /** Group text runs into lines, then lines into paragraphs. */
  function analyseRuns(runs) {
    if (!runs.length) return [];

    // Lines: runs sharing a baseline.
    runs.sort((p, q) => q.y - p.y || p.x - q.x);
    const lines = [];
    for (const run of runs) {
      const line = lines[lines.length - 1];
      if (line && Math.abs(line.y - run.y) <= Math.max(2, run.size * 0.35)) {
        line.runs.push(run);
      } else {
        lines.push({ y: run.y, runs: [run] });
      }
    }
    for (const line of lines) {
      line.runs.sort((p, q) => p.x - q.x);
      line.size = Math.max(...line.runs.map((r) => r.size));
      line.x = line.runs[0].x;
      line.right = Math.max(...line.runs.map((r) => r.x + r.width));
      // Insert spaces between runs that are visibly apart.
      let text = "";
      let lastEnd = null;
      for (const r of line.runs) {
        if (lastEnd !== null && r.x - lastEnd > r.size * 0.2 && !text.endsWith(" ") && !r.text.startsWith(" ")) text += " ";
        text += r.text;
        lastEnd = r.x + r.width;
      }
      line.text = text.replace(/\s+/g, " ").trim();
    }

    // Body size = size of most characters; headings are clearly larger.
    const sizeChars = new Map();
    for (const line of lines) sizeChars.set(Math.round(line.size), (sizeChars.get(Math.round(line.size)) || 0) + line.text.length);
    const bodySize = [...sizeChars.entries()].sort((p, q) => q[1] - p[1])[0][0];

    // Paragraphs: a bigger gap, a size change, or a new indent starts a new one.
    const paragraphs = [];
    let prev = null;
    for (const line of lines) {
      const gap = prev ? prev.y - line.y : 0;
      const sameSize = prev && Math.abs(prev.size - line.size) < 1;
      const prevEndsSentence = prev && /[.!?:]["”')]?$/.test(prev.text);
      const prevShort = prev && prev.right < line.right - line.size * 4; // previous line stopped early
      const newPara = !prev || gap > line.size * 1.6 || !sameSize || line.x > prev.x + line.size * 1.2 || (prevShort && prevEndsSentence);
      if (newPara) {
        const level = line.size >= bodySize * 1.6 ? 1 : line.size >= bodySize * 1.25 ? 2 : 0;
        paragraphs.push({ lines: [line], size: line.size, level, bold: line.runs.every((r) => r.bold), italic: line.runs.every((r) => r.italic) });
      } else {
        paragraphs[paragraphs.length - 1].lines.push(line);
      }
      prev = line;
    }
    for (const p of paragraphs) {
      let text = "";
      for (const line of p.lines) {
        if (text.endsWith("-") && /^[a-z]/.test(line.text)) text = text.slice(0, -1) + line.text; // de-hyphenate
        else text += (text ? " " : "") + line.text;
      }
      p.text = text;
    }
    return paragraphs;
  }

  /* ================= pictures ================= */

  // a×b: apply b first, then a (the same order as canvas transforms and PDF.js Util.transform).
  function multiply(a, b) {
    return [
      a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
    ];
  }

  /**
   * Where the page paints its pictures, in the page's own points (y up): follows the transformation
   * matrix through the page's drawing operations. Leaves out tiny ones (icons, bullets,
   * lines drawn as images) and ones covering most of the page (a scan or a background).
   */
  async function findPictures(page, OPS) {
    const [vx0, vy0, vx1, vy1] = page.view;  // the visible page box in PDF points
    const pageArea = (vx1 - vx0) * (vy1 - vy0);
    const list = await page.getOperatorList();
    const paints = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject]);
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    const boxes = [];
    for (let i = 0; i < list.fnArray.length; i++) {
      const fn = list.fnArray[i];
      const args = list.argsArray[i];
      if (fn === OPS.save) stack.push(ctm);
      else if (fn === OPS.restore) ctm = stack.pop() || ctm;
      else if (fn === OPS.transform) ctm = multiply(ctm, args);
      else if (fn === OPS.paintFormXObjectBegin) {
        stack.push(ctm);
        if (args && args[0]) ctm = multiply(ctm, args[0]);
      } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
      else if (paints.has(fn)) {
        // An image fills the unit square of the current matrix.
        const xs = [ctm[4], ctm[0] + ctm[4], ctm[2] + ctm[4], ctm[0] + ctm[2] + ctm[4]];
        const ys = [ctm[5], ctm[1] + ctm[5], ctm[3] + ctm[5], ctm[1] + ctm[3] + ctm[5]];
        const box = {
          left: Math.max(vx0, Math.min(...xs)), right: Math.min(vx1, Math.max(...xs)),
          bottom: Math.max(vy0, Math.min(...ys)), top: Math.min(vy1, Math.max(...ys)),
        };
        const w = box.right - box.left;
        const h = box.top - box.bottom;
        if (w < 24 || h < 24 || w * h > 0.8 * pageArea) continue;
        if (boxes.some((b) => Math.abs(b.left - box.left) < 1 && Math.abs(b.top - box.top) < 1 && Math.abs(b.right - box.right) < 1)) continue;
        boxes.push(box);
        if (boxes.length >= 50) break;
      }
    }
    return boxes;
  }

  /** Cut each picture out of the rendered page: JPEG bytes, its place as displayed (y up) and its size in points. */
  async function cutPictures(pdf, n, page, boxes) {
    const { canvas, width } = await T.renderPage(pdf, n, 150);
    const scale = canvas.width / width;
    const vp = page.getViewport({ scale: 1 });
    const out = [];
    try {
      for (const box of boxes) {
        // PDF points (y up) -> page pixels at scale 1 (y down, page rotation applied).
        const [a, b, c, d, e, f] = vp.transform;
        const x0 = a * box.left + c * box.bottom + e;
        const y0 = b * box.left + d * box.bottom + f;
        const x1 = a * box.right + c * box.top + e;
        const y1 = b * box.right + d * box.top + f;
        const sx = Math.max(0, Math.floor(Math.min(x0, x1) * scale));
        const sy = Math.max(0, Math.floor(Math.min(y0, y1) * scale));
        const sw = Math.min(canvas.width - sx, Math.ceil(Math.abs(x1 - x0) * scale));
        const sh = Math.min(canvas.height - sy, Math.ceil(Math.abs(y1 - y0) * scale));
        if (sw < 4 || sh < 4) continue;
        const piece = document.createElement("canvas");
        piece.width = sw;
        piece.height = sh;
        piece.getContext("2d").drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
        const bytes = await T.canvasToBytes(piece, "image/jpeg", 0.85);
        piece.width = piece.height = 0;
        out.push({ top: vp.height - Math.min(y0, y1), middle: (x0 + x1) / 2, bytes, widthPt: sw / scale, heightPt: sh / scale });
      }
    } finally {
      canvas.width = canvas.height = 0;
    }
    return out;
  }

  /* ================= docx writing ================= */

  const MAX_WORD_PAGE = 1584; // Word refuses pages over 22 inches a side

  function paragraphXml(p) {
    const pPr = p.level ? `<w:pPr><w:pStyle w:val="Heading${p.level}"/></w:pPr>` : "";
    const rPr = [];
    if (p.bold && !p.level) rPr.push("<w:b/>");
    if (p.italic) rPr.push("<w:i/>");
    if (!p.level) rPr.push(`<w:sz w:val="${Math.round(Math.max(8, Math.min(p.size, 72)) * 2)}"/>`);
    const rp = rPr.length ? `<w:rPr>${rPr.join("")}</w:rPr>` : "";
    return `<w:p>${pPr}<w:r>${rp}<w:t xml:space="preserve">${esc(p.text)}</w:t></w:r></w:p>`;
  }

  function imageXml(relId, index, widthEmu, heightEmu) {
    return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${widthEmu}" cy="${heightEmu}"/><wp:docPr id="${index}" name="Picture ${index}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${index}" name="image${index}.jpg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  }

  const PAGE_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';

  function buildDocx({ bodyParts, pageWidthPt, pageHeightPt, images, title }) {
    const twips = (pt) => Math.round(Math.min(pt, MAX_WORD_PAGE) * 20);
    const margin = twips(56.7); // 2 cm
    const landscape = pageWidthPt > pageHeightPt;
    const sectPr = `<w:sectPr><w:pgSz w:w="${twips(pageWidthPt)}" w:h="${twips(pageHeightPt)}"${landscape ? ' w:orient="landscape"' : ""}/><w:pgMar w:top="${margin}" w:right="${margin}" w:bottom="${margin}" w:left="${margin}" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>`;
    const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${bodyParts.join("")}${sectPr}</w:body></w:document>`;

    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style></w:styles>`;

    const imageRels = images.map((img, i) => `<Relationship Id="${img.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i + 1}.jpg"/>`).join("");
    const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${imageRels}</Relationships>`;

    const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;

    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(title)}</dc:title><dc:creator></dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`;

    const enc = (s) => new TextEncoder().encode(s);
    const zip = new T.Zip();
    zip.add("[Content_Types].xml", enc(contentTypes));
    zip.add("_rels/.rels", enc(rels));
    zip.add("word/document.xml", enc(document));
    zip.add("word/styles.xml", enc(styles));
    zip.add("word/_rels/document.xml.rels", enc(docRels));
    zip.add("docProps/core.xml", enc(core));
    images.forEach((img, i) => zip.add(`word/media/image${i + 1}.jpg`, img.bytes));
    return zip.build();
  }

  /* ================= tool ================= */

  const handler = T.initTool({
    files: { multiple: false, accept: "pdf" },
    busyText: "Converting…",
    reset() {
      $("wordMode").value = "text";
      $("pageBreaks").checked = true;
      $("keepPictures").checked = true;
      $("pages").value = "";
    },

    async process() {
      const file = handler.getSingleFile();
      if (!file) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });

      const pdf = await T.openWithPdfjs(file);
      try {
        const total = pdf.numPages;
        const input = $("pages").value.trim();
        const targets = input ? T.parsePageRanges(input, total) : Array.from({ length: total }, (_, i) => i + 1);
        if (!targets.length) throw new T.ToolError("Please choose the pages to convert, or leave the field empty for all pages.", { category: "pages" });

        handler.lock();
        const mode = $("wordMode").value;
        const breaks = $("pageBreaks").checked;
        const first = await pdf.getPage(targets[0]);
        const vp = first.getViewport({ scale: 1 });
        first.cleanup();
        const keepPictures = mode === "text" && $("keepPictures").checked;
        const OPS = keepPictures ? (await T.loadPdfjs()).OPS : null;
        // Inside the 2 cm margins of the Word page, as buildDocx() sets it up.
        const usableWidth = Math.max(36, Math.min(vp.width, MAX_WORD_PAGE) - 2 * 56.7);
        const usableHeight = Math.max(36, Math.min(vp.height, MAX_WORD_PAGE) - 2 * 56.7);
        let pictureCount = 0;

        const bodyParts = [];
        const images = [];
        let chars = 0;
        let paragraphCount = 0;

        for (let i = 0; i < targets.length; i++) {
          const n = targets[i];
          T.busy(`Converting page ${n} (${i + 1} of ${targets.length})…`);
          await T.nextFrame();
          try {
            if (i > 0 && (breaks || mode === "images")) bodyParts.push(PAGE_BREAK);
            if (mode === "images") {
              const { canvas, width, height } = await T.renderPage(pdf, n, 150);
              const bytes = await T.canvasToBytes(canvas, "image/jpeg", 0.85);
              canvas.width = canvas.height = 0;
              const relId = `rIdImg${i + 1}`;
              images.push({ relId, bytes });
              // A little under the full height: the line around the picture needs room too, or
              // Word puts the picture alone on the next page.
              const scale = Math.min(1, usableWidth / width, (usableHeight - 24) / height);
              const emu = (pt) => Math.round(pt * scale * 12700);
              bodyParts.push(imageXml(relId, i + 1, emu(width), emu(height)));
              chars += 1;
            } else {
              const page = await pdf.getPage(n);
              const content = await page.getTextContent();
              let pictures = [];
              await page.getOperatorList(); // also loads the fonts, whose names tell bold and italic
              const fontName = fontNamer(page);
              const viewport = page.getViewport({ scale: 1 });
              const blocks = splitColumns(pageRuns(content, viewport, fontName));
              if (keepPictures) {
                const boxes = await findPictures(page, OPS);
                if (boxes.length) pictures = (await cutPictures(pdf, n, page, boxes)).sort((p, q) => q.top - p.top);
              }
              page.cleanup();
              const addPicture = (pic) => {
                const relId = `rIdImg${images.length + 1}`;
                images.push({ relId, bytes: pic.bytes });
                const fit = Math.min(1, usableWidth / pic.widthPt, (usableHeight - 24) / pic.heightPt);
                const emu = (pt) => Math.round(pt * fit * 12700);
                bodyParts.push(imageXml(relId, images.length, emu(pic.widthPt), emu(pic.heightPt)));
                pictureCount += 1;
              };
              // Each picture goes into the column it stands in, before the first paragraph
              // that starts below its top edge.
              const homeOf = (pic) => {
                const i = blocks.findIndex((runs) => pic.middle >= Math.min(...runs.map((r) => r.x)) && pic.middle <= Math.max(...runs.map((r) => r.x + r.width)));
                return i < 0 ? 0 : i;
              };
              for (let k = 0; k < Math.max(1, blocks.length); k++) {
                const mine = pictures.filter((pic) => homeOf(pic) === k);
                for (const p of analyseRuns(blocks[k] || [])) {
                  while (mine.length && p.lines[0].y <= mine[0].top) addPicture(mine.shift());
                  bodyParts.push(paragraphXml(p));
                  chars += p.text.length;
                  paragraphCount += 1;
                }
                mine.forEach(addPicture);
              }
            }
          } finally {
            T.idle();
          }
        }

        if (!chars && !pictureCount) {
          throw new T.ToolError("No text was found. This PDF is probably a scan; run it through OCR PDF first, or choose “Page images” to keep the pages as pictures.", { category: "no-text", link: T.OCR_LINK });
        }

        const bytes = buildDocx({ bodyParts, pageWidthPt: vp.width, pageHeightPt: vp.height, images, title: T.makeFilename(file.name, "", "docx").replace(/\.docx$/, "") });
        T.finish(bytes, T.makeFilename(file.name, "", "docx"), {
          type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          note: mode === "images"
            ? `Created a Word document with ${targets.length} page image${targets.length === 1 ? "" : "s"}.`
            : `Converted ${targets.length} page${targets.length === 1 ? "" : "s"} into ${paragraphCount} paragraph${paragraphCount === 1 ? "" : "s"} (${chars.toLocaleString()} characters)`
              + (pictureCount ? ` and ${pictureCount} picture${pictureCount === 1 ? "" : "s"}.` : "."),
        });
      } finally {
        pdf.release();
      }
    },
  });
})();
