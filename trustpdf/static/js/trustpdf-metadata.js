/**
 * Hidden data in PDFs and JPEGs, and how to take it out. Shared by Remove PDF
 * Metadata, the Metadata Editor and Images to PDF (window.TrustPDF.metadata).
 * The functions that take a document need pdf-lib (PDFLib) on the page.
 */
(function () {
  "use strict";
  const T = window.TrustPDF;
  const N = (name) => PDFLib.PDFName.of(name);

  /* ------------------------------ JPEG ------------------------------ */

  /** The Orientation tag (1-8) of an EXIF block ("Exif\0\0" + TIFF); 1 when absent or unreadable. */
  function exifOrientation(seg) {
    try {
      if (seg.length < 14 || String.fromCharCode(...seg.subarray(0, 4)) !== "Exif") return 1;
      const view = new DataView(seg.buffer, seg.byteOffset + 6, seg.length - 6);
      const little = view.getUint16(0) === 0x4949;
      const ifd = view.getUint32(4, little);
      const count = view.getUint16(ifd, little);
      for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (view.getUint16(entry, little) === 0x0112) {
          const value = view.getUint16(entry + 8, little);
          return value >= 1 && value <= 8 ? value : 1;
        }
      }
    } catch (_) { /* a damaged EXIF block: treat the photo as upright */ }
    return 1;
  }

  /**
   * A JPEG is written into a PDF as it is, so everything in the file travels
   * with it: EXIF (camera, date, often the GPS position), XMP, IPTC,
   * comments, the preview picture, and whatever a phone appends after the
   * image (a depth map, the video of a "motion photo"). This returns the same
   * picture, bit for bit, without those parts, and the orientation the EXIF
   * block asked for, which PDF readers do not apply by themselves.
   * Returns null when the bytes are not a JPEG this reads with confidence;
   * the caller then uses the file unchanged.
   */
  function cleanJpeg(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    const parts = [bytes.subarray(0, 2)];
    let orientation = 1;
    let at = 2;
    for (;;) {
      if (at + 4 > bytes.length || bytes[at] !== 0xff) return null;
      while (bytes[at + 1] === 0xff) at += 1; // fill bytes before a marker
      const marker = bytes[at + 1];
      if (marker === 0xda) break; // start of scan: the picture data follows
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker <= 0x01) return null;
      const length = (bytes[at + 2] << 8) | bytes[at + 3];
      if (length < 2 || at + 2 + length > bytes.length) return null;
      const data = bytes.subarray(at + 4, at + 2 + length);
      const tag = String.fromCharCode(...data.subarray(0, 12));
      if (marker === 0xe1 && tag.startsWith("Exif")) orientation = exifOrientation(data);
      // Kept: everything needed to decode the picture and show its colours right
      // (JFIF header, ICC colour profile, Adobe colour marker). Dropped: the other
      // application blocks (E1 EXIF/XMP, ED IPTC, maker notes...) and comments.
      const app = marker >= 0xe0 && marker <= 0xef;
      const jfif = marker === 0xe0 && tag.startsWith("JFIF\0") && length >= 16;
      const keep = !(app || marker === 0xfe) || jfif || marker === 0xee || (marker === 0xe2 && tag.startsWith("ICC_PROFILE"));
      if (jfif && length > 16) {
        // The JFIF header may carry a small preview picture, which can show the photo as it was
        // before it was edited: keep the header, say "no preview".
        const header = bytes.slice(at, at + 18);
        header.set([0, 16], 2);
        header.set([0, 0], 16);
        parts.push(header);
      } else if (keep) {
        parts.push(bytes.subarray(at, at + 2 + length));
      }
      at += 2 + length;
    }
    // Picture data: up to the end-of-image marker; what a phone appends after it is left out.
    const scan = at;
    let end = -1;
    for (let i = scan + 2; i + 1 < bytes.length; i++) {
      if (bytes[i] !== 0xff) continue;
      const m = bytes[i + 1];
      if (m === 0xd9) { end = i + 2; break; }
      if (m === 0x00 || m === 0xff || (m >= 0xd0 && m <= 0xd7)) continue; // data, fill, restart
      // A segment between scans of a progressive JPEG (tables, the next scan header).
      if (i + 3 >= bytes.length) break;
      i += 1 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    }
    parts.push(bytes.subarray(scan, end > 0 ? end : bytes.length));
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return { bytes: out, orientation };
  }

  /**
   * The same for a JPEG 2000 picture (JPXDecode). In a JP2 file the hidden data sits in boxes
   * of its own: "xml " and "uuid" (XMP, EXIF, GPS position) and "uinf". Returns null when the
   * bytes cannot be followed with confidence.
   */
  function cleanJpeg2000(bytes) {
    const magic = [0, 0, 0, 12, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a];
    if (bytes[0] === 0xff && bytes[1] === 0x4f) return { bytes }; // a bare codestream has no boxes
    if (bytes.length < 12 || magic.some((b, i) => bytes[i] !== b)) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const parts = [];
    let at = 0;
    while (at < bytes.length) {
      if (at + 8 > bytes.length) return null;
      let size = view.getUint32(at);
      const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
      if (size === 0) size = bytes.length - at; // the last box: to the end of the file
      else if (size === 1) size = at + 16 <= bytes.length ? view.getUint32(at + 8) * 2 ** 32 + view.getUint32(at + 12) : 0;
      if (size < 8 || at + size > bytes.length) return null;
      if (!["xml ", "uuid", "uinf"].includes(type)) parts.push(bytes.subarray(at, at + size));
      at += size;
    }
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return { bytes: out };
  }

  /* --------------------- Info dictionary and XMP --------------------- */

  // Info entries with a field in the Metadata Editor, the two dates, and /Trapped (a print setting, not about the author).
  const KNOWN_INFO = ["Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate", "Trapped"];

  /** Names of the other entries of the Info dictionary, e.g. Company or Manager from Word. */
  function otherInfoKeys(doc) {
    return doc.getInfoDict().entries().map(([key]) => key.decodeText()).filter((name) => !KNOWN_INFO.includes(name));
  }

  const dictOf = (obj) => (obj instanceof PDFLib.PDFDict ? obj : obj instanceof PDFLib.PDFStream ? obj.dict : null);

  /**
   * Remove every XMP metadata stream: the document's own and those of single
   * pages, images and fonts (a photo's XMP can hold the camera and the place).
   * The streams themselves are deleted, not just the references to them:
   * pdf-lib writes every object it holds, referenced or not.
   * Returns how many were removed (0 when there were none).
   */
  function removeXmp(doc) {
    const context = doc.context;
    const key = N("Metadata");
    const isXmp = (obj) => obj instanceof PDFLib.PDFStream && obj.dict.get(N("Type")) === key;
    const gone = new Set();
    let inline = 0;
    for (const [ref, obj] of context.enumerateIndirectObjects()) {
      if (isXmp(obj)) {
        context.delete(ref);
        gone.add(ref);
        continue;
      }
      const dict = dictOf(obj);
      const value = dict && dict.get(key);
      if (!value) continue;
      const target = value instanceof PDFLib.PDFRef ? context.lookup(value) : value;
      // The catalog's /Metadata is always XMP; elsewhere only a stream that says so (or one already
      // deleted). Some programs leave out /Type and only write /Subtype /XML.
      const xml = target instanceof PDFLib.PDFStream && target.dict.lookup(N("Subtype")) === N("XML");
      if (dict === doc.catalog || target === undefined || isXmp(target) || xml) {
        dict.delete(key);
        if (value instanceof PDFLib.PDFRef) {
          if (target !== undefined) gone.add(value);
          context.delete(value);
        } else {
          inline += 1;
        }
      }
    }
    return gone.size + inline;
  }

  /* ------------------------- Remove everything ------------------------- */

  /** A PDF text or name value as a readable string. */
  function textOf(context, value) {
    try {
      const obj = value instanceof PDFLib.PDFRef ? context.lookup(value) : value;
      if (obj && typeof obj.decodeText === "function") return obj.decodeText();
      return obj === undefined || obj === null ? "" : String(obj);
    } catch (_) {
      return "";
    }
  }

  /** "D:20240131120000+01'00'" as a date the visitor can read; the raw text when it is not a PDF date. */
  function dateText(context, value) {
    try {
      const obj = value instanceof PDFLib.PDFRef ? context.lookup(value) : value;
      if (obj && typeof obj.decodeDate === "function") return obj.decodeDate().toLocaleString();
    } catch (_) { /* not a well-formed date */ }
    return textOf(context, value);
  }

  /** A few telling values from an XMP packet, for the list shown before cleaning. */
  function xmpHighlights(stream) {
    try {
      const bytes = PDFLib.decodePDFRawStream(stream).decode();
      const xml = new TextDecoder("utf-8").decode(bytes.subarray(0, 200000));
      const out = [];
      const creator = /<dc:creator>[\s\S]*?<rdf:li[^>]*>([^<]{1,120})</.exec(xml);
      if (creator) out.push(`author “${creator[1].trim()}”`);
      const tool = /<xmp:CreatorTool>([^<]{1,120})</.exec(xml) || /xmp:CreatorTool="([^"]{1,120})"/.exec(xml);
      if (tool) out.push(`made with “${tool[1].trim()}”`);
      if (/<xmpMM:History>/.test(xml)) out.push("editing history");
      return out;
    } catch (_) {
      return [];
    }
  }

  /** Every object reachable from the document's catalog (and its Encrypt dictionary), as a Set of reference tags. */
  function reachable(doc) {
    const context = doc.context;
    const seen = new Set();
    const stack = [context.trailerInfo.Root, context.trailerInfo.Info, context.trailerInfo.Encrypt];
    while (stack.length) {
      const item = stack.pop();
      if (!item) continue;
      if (item instanceof PDFLib.PDFRef) {
        if (seen.has(item.tag)) continue;
        seen.add(item.tag);
        stack.push(context.lookup(item));
      } else if (item instanceof PDFLib.PDFArray) {
        for (let i = 0; i < item.size(); i++) stack.push(item.get(i));
      } else {
        const dict = dictOf(item);
        if (dict) for (const [, value] of dict.entries()) stack.push(value);
      }
    }
    return seen;
  }

  /**
   * Delete the objects nothing refers to. Returns how many there were, not
   * counting the file's own plumbing, which is never referred to: its
   * cross-reference and object streams (the copy pdf-lib read them from; an
   * old object stream still holds the text of every object that was in it) and
   * the tables of a file prepared for fast web view.
   */
  function dropUnreachable(doc) {
    const keep = reachable(doc);
    const all = doc.context.enumerateIndirectObjects();
    const fastWebView = all.some(([, obj]) => obj instanceof PDFLib.PDFDict && obj.has(N("Linearized")));
    let count = 0;
    for (const [ref, obj] of all) {
      if (keep.has(ref.tag)) continue;
      doc.context.delete(ref);
      const dict = dictOf(obj);
      const type = dict && dict.get(N("Type"));
      const plumbing = !dict || type === N("XRef") || type === N("ObjStm") || dict.has(N("Linearized"))
        || (fastWebView && obj instanceof PDFLib.PDFStream && !type && dict.has(N("S")) && !dict.has(N("Subtype")));
      if (!plumbing) count += 1;
    }
    return count;
  }

  const filterNames = (dict) => {
    const nameOf = (f) => (f instanceof PDFLib.PDFName ? f.decodeText() : "?");
    const filter = dict.lookup(N("Filter"));
    if (filter instanceof PDFLib.PDFArray) return filter.asArray().map((_, i) => nameOf(filter.lookup(i)));
    return filter ? [nameOf(filter)] : [];
  };

  /**
   * The picture file inside an image stream, without its hidden blocks. A JPEG is mostly
   * stored as it is, but some programs pack it once more (/Filter [/FlateDecode /DCTDecode]);
   * that wrapping is undone, or the EXIF block inside would go unnoticed.
   * Returns { stream } (a replacement), {} when there is nothing to remove, or
   * { unread: true } when the picture could not be followed.
   */
  function cleanPicture(context, stream) {
    const filters = filterNames(stream.dict);
    const kind = filters[filters.length - 1];
    if (kind !== "DCTDecode" && kind !== "JPXDecode") return {};
    try {
      const last = filters.length - 1;
      let packed = stream.contents;
      let parms = stream.dict.lookup(N("DecodeParms"));
      if (last > 0) {
        const outer = stream.dict.clone(context);
        outer.set(N("Filter"), context.obj(filters.slice(0, last)));
        if (parms instanceof PDFLib.PDFArray) {
          outer.set(N("DecodeParms"), context.obj(parms.asArray().slice(0, last)));
          parms = parms.size() > last ? parms.lookup(last) : undefined;
        }
        packed = PDFLib.decodePDFRawStream(PDFLib.PDFRawStream.of(outer, stream.contents)).decode();
      }
      const clean = kind === "DCTDecode" ? cleanJpeg(packed) : cleanJpeg2000(packed);
      if (!clean) return { unread: true };
      if (clean.bytes.length >= packed.length) return {};
      const dict = stream.dict.clone(context);
      dict.set(N("Length"), context.obj(clean.bytes.length));
      if (last > 0) {
        dict.set(N("Filter"), N(kind));
        if (parms instanceof PDFLib.PDFDict) dict.set(N("DecodeParms"), parms);
        else dict.delete(N("DecodeParms"));
      }
      return { stream: PDFLib.PDFRawStream.of(dict, clean.bytes) };
    } catch (_) {
      return { unread: true };
    }
  }

  /**
   * Take everything out of `doc` that describes the document, its author or
   * its history rather than being part of what a reader sees on the pages:
   *
   * - the document properties (Info dictionary: title, author, software, dates, custom entries);
   * - XMP metadata of the document, its pages, images and fonts;
   * - EXIF, GPS, comments and other hidden blocks inside embedded JPEG and JPEG 2000 photos;
   * - page thumbnails (they can show an older state of a page);
   * - private application data (/PieceInfo: Illustrator, InDesign, Photoshop... keep
   *   editable originals and settings there) and the /LastModified stamps that go with it;
   * - the file identifier, which is the same in every copy and later version of a file;
   * - the names of the people who wrote comments (option `commentAuthors`, default on);
   * - objects nothing refers to any more: leftovers of earlier edits.
   *
   * The pages, text, images, links, bookmarks, form fields, comments and attachments stay.
   * Returns a report of what was found; `report.total` is 0 for a file that is already clean.
   * The document is changed in place, so scan a file by cleaning a throwaway copy.
   */
  function clean(doc, { commentAuthors = true } = {}) {
    const context = doc.context;
    const report = {
      info: [],            // [label, value] of each document property
      xmp: 0, xmpDetails: [],
      photos: 0,           // embedded photos that carried hidden blocks
      unread: 0,           // embedded photos that could not be checked for them
      thumbnails: 0,
      appData: 0,
      fileId: false,
      commentAuthors: [],  // distinct names
      comments: 0,         // comments that carried a name
      leftovers: 0,
      attachments: false,  // kept; reported so the visitor knows
    };

    // What nothing refers to in the file as it arrived. Counted first, so that
    // the objects unlinked below are not reported as "leftovers" too.
    report.leftovers = dropUnreachable(doc);

    // 1. Document properties.
    const infoRef = context.trailerInfo.Info;
    const info = infoRef && context.lookup(infoRef);
    let trapped;
    if (info instanceof PDFLib.PDFDict) {
      const labels = { Creator: "Created with", Producer: "PDF software", CreationDate: "Created", ModDate: "Last changed" };
      for (const [key, value] of info.entries()) {
        const name = key.decodeText();
        if (name === "Trapped") { trapped = value; continue; }
        const text = /Date$/.test(name) ? dateText(context, value) : textOf(context, value);
        report.info.push([labels[name] || name, text.length > 200 ? `${text.slice(0, 200)}…` : text]);
      }
    }
    if (infoRef) {
      if (infoRef instanceof PDFLib.PDFRef) context.delete(infoRef);
      context.trailerInfo.Info = trapped ? context.register(context.obj({ Trapped: trapped })) : undefined;
    }

    // 2. XMP.
    for (const [, obj] of context.enumerateIndirectObjects()) {
      if (obj instanceof PDFLib.PDFStream && obj.dict.get(N("Type")) === N("Metadata")) {
        for (const line of xmpHighlights(obj)) if (!report.xmpDetails.includes(line)) report.xmpDetails.push(line);
      }
    }
    report.xmp = removeXmp(doc);

    // 3. Everything else, object by object.
    for (const [ref, obj] of context.enumerateIndirectObjects()) {
      const dict = dictOf(obj);
      if (!dict) continue;

      if (dict.has(N("PieceInfo"))) {
        dict.delete(N("PieceInfo"));
        dict.delete(N("LastModified"));
        report.appData += 1;
      }
      if (dict.has(N("Thumb"))) {
        dict.delete(N("Thumb"));
        report.thumbnails += 1;
      }

      // Comments: /T is the author's name. A form field's /T is the field's own name and stays.
      const subtype = dict.get(N("Subtype"));
      if (commentAuthors && dict.has(N("T")) && subtype instanceof PDFLib.PDFName
          && subtype !== N("Widget") && !dict.has(N("FT")) && (dict.has(N("Rect")) || dict.get(N("Type")) === N("Annot"))) {
        const name = textOf(context, dict.get(N("T"))).trim();
        if (name && !report.commentAuthors.includes(name)) report.commentAuthors.push(name);
        dict.delete(N("T"));
        report.comments += 1;
      }

      // Photos stored as JPEG: the JPEG file sits in the PDF whole, hidden blocks included.
      if (obj instanceof PDFLib.PDFRawStream) {
        const { stream, unread } = cleanPicture(context, obj);
        if (stream) {
          context.assign(ref, stream);
          report.photos += 1;
        }
        if (unread) report.unread += 1;
      }
    }

    // 4. The file identifier.
    if (context.trailerInfo.ID) {
      context.trailerInfo.ID = undefined;
      report.fileId = true;
    }

    // 5. What the steps above unlinked (thumbnail images, application data, often large).
    dropUnreachable(doc);

    const names = doc.catalog.lookup(N("Names"));
    report.attachments = names instanceof PDFLib.PDFDict && names.has(N("EmbeddedFiles"));

    report.total = report.info.length + report.xmp + report.photos + report.thumbnails + report.appData
      + report.comments + report.leftovers + (report.fileId ? 1 : 0);
    return report;
  }

  /**
   * Remove everything clean() finds from a file, save it, then open the saved bytes and look
   * again: refuses (category "engine") rather than hand back a file that still has some.
   */
  async function removeAll(file, options = {}) {
    const doc = await T.loadPdf(file);
    const report = clean(doc, options);
    const bytes = await doc.save();
    const check = clean(await T.loadPdf(bytes), options);
    if (check.total) {
      throw new T.ToolError("Some metadata could not be removed from this PDF, so no file was saved. Please report this file's kind (which program made it) on GitHub.", { category: "engine" });
    }
    return { bytes, report };
  }

  /** One sentence saying what clean() took out. */
  function summary(report) {
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const parts = [];
    if (report.info.length) parts.push(plural(report.info.length, "document property", "document properties"));
    if (report.xmp) parts.push("the hidden XMP metadata");
    if (report.photos) parts.push(`hidden data in ${plural(report.photos, "picture", "pictures")}`);
    if (report.comments) parts.push(`the names on ${plural(report.comments, "comment", "comments")}`);
    if (report.thumbnails) parts.push(plural(report.thumbnails, "page thumbnail", "page thumbnails"));
    if (report.appData) parts.push("private application data");
    if (report.leftovers) parts.push(plural(report.leftovers, "leftover object", "leftover objects"));
    if (report.fileId) parts.push("the file identifier");
    return `Removed: ${parts.join(", ")}.`;
  }

  /** What the final check can claim; a picture that could not be read is said, not passed over. */
  function verdict(report) {
    if (!report.unread) return "Checked: the saved file has none left.";
    return `Checked: nothing else is left, but ${report.unread === 1 ? "1 picture is" : `${report.unread} pictures are`} damaged or unusual and could not be checked for hidden data.`;
  }

  T.metadata = { verdict, cleanJpeg, otherInfoKeys, removeXmp, clean, removeAll, summary };
})();
