// Browser smoke test: every tool processes a fixture and produces a download.
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const BASE = process.env.BASE_URL || "http://127.0.0.1:8765";
const FIX = path.join(__dirname, "fixtures");
const OUT = path.join(__dirname, "output");
fs.mkdirSync(OUT, { recursive: true });

// Inspect the produced PDF inside the page with pdf-lib (output uses compressed object streams).
let page;
// Merge and Split do their pdf-lib work in a worker, so those pages do not load pdf-lib themselves.
const needPdfLib = async () => {
  if (!(await page.evaluate(() => typeof PDFLib !== "undefined"))) await page.addScriptTag({ url: `${BASE}/static/js/pdf-lib.min.js` });
};
const inspect = async () => { await needPdfLib(); return page.evaluate(async () => {
  const d = await PDFLib.PDFDocument.load(TrustPDF.download.bytes, { updateMetadata: false });
  return { pages: d.getPageCount(), title: d.getTitle() || "", author: d.getAuthor() || "",
           producer: d.getProducer() || "", xmp: d.catalog.has(PDFLib.PDFName.of("Metadata")),
           rotations: d.getPages().map((p) => p.getRotation().angle) };
}); };

// Text of each page of a produced PDF, read with PDF.js in a page that has it loaded.
async function pageText(file) {
  const b64 = fs.readFileSync(file).toString("base64");
  const p = await page.context().newPage();
  await p.goto(`${BASE}/tools/pdf-to-text/`);
  const result = await p.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const pdf = await TrustPDF.openWithPdfjs(bytes);
    const out = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const c = await (await pdf.getPage(n)).getTextContent();
      out.push(c.items.map((i) => i.str).join(" "));
    }
    return out;
  }, b64);
  await p.close();
  return result;
}

// Every stream in a PDF, inflated where it is compressed, plus the raw bytes:
// what anyone could dig out of the file, referenced by a page or not.
function allPdfText(buf) {
  const parts = [buf.toString("latin1")];
  let at = 0;
  for (;;) {
    const start = buf.indexOf("stream", at);
    if (start < 0) break;
    let body = start + 6;
    if (buf[body] === 0x0d) body++;
    if (buf[body] === 0x0a) body++;
    const end = buf.indexOf("endstream", body);
    if (end < 0) break;
    try { parts.push(zlib.inflateSync(buf.subarray(body, end)).toString("latin1")); } catch (_) { /* not flate */ }
    at = end + 9;
  }
  return parts.join("\n");
}

// ONLY=redact node tests/e2e/smoke.js runs just the tests whose name contains "redact".
const ONLY = process.env.ONLY || "";

async function run(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  process.stdout.write(`${name.padEnd(40)}`);
  try {
    const result = await fn();
    console.log("OK", result || "");
  } catch (e) {
    console.log("FAIL", e.message.split("\n")[0]);
    process.exitCode = 1;
  }
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1100, height: 900 } });
  page = await context.newPage();
  const problems = [];
  page.on("console", (m) => { if (m.type() === "error") problems.push(`console (${page.url()}): ${m.text()}`); });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));

  async function open(tool) {
    await page.goto(`${BASE}/tools/${tool}/`, { waitUntil: "load" });
  }
  async function download() {
    await page.locator("#downloadArea").waitFor({ state: "visible", timeout: 30000 });
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#downloadBtn")]);
    const file = path.join(OUT, dl.suggestedFilename());
    await dl.saveAs(file);
    return { file, buf: fs.readFileSync(file), name: dl.suggestedFilename() };
  }
  async function waitIdle() {
    await page.locator("#busyIndicator").waitFor({ state: "hidden" });
  }

  await run("keyboard: drop zone focus + enter", async () => {
    await open("merge-pdf");
    await page.waitForFunction(() => window.TrustPDF && TrustPDF.fileHandler);
    await page.waitForLoadState("load");
    await page.waitForTimeout(300);
    // Headless Chromium sometimes drops the first synthetic key press on a fresh page; a person would just press again.
    let chooser;
    for (let attempt = 0; attempt < 4 && !chooser; attempt++) {
      await page.focus("#dropZone");
      [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null),
        page.keyboard.press("Enter"),
      ]);
    }
    if (!chooser) throw new Error("Enter on the drop zone did not open the file chooser");
    return chooser.isMultiple() ? "file chooser opened (multiple)" : "opened";
  });

  await run("button before a file -> picker, no error", async () => {
    for (const tool of ["merge-pdf", "pdf-metadata-editor"]) {
      await open(tool);
      await page.waitForFunction(() => window.TrustPDF);
      await page.evaluate(() => { window.__errors = []; window.tpError = (c) => window.__errors.push(c); });
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null),
        page.click("#processBtn"),
      ]);
      if (!chooser) throw new Error(`${tool}: the button did not open the file picker`);
      if (await page.locator("#toolMessage .alert-danger").count()) throw new Error(`${tool}: showed an error`);
      if (!(await page.locator("#toolMessage .alert-info").count())) throw new Error(`${tool}: no hint shown`);
      const errors = await page.evaluate(() => window.__errors);
      if (errors.length) throw new Error(`${tool}: reported error ${errors}`);
    }
  });

  await run("merge", async () => {
    await open("merge-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "five pages.pdf"), path.join(FIX, "three.pdf")]);
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 8) throw new Error(`expected 8 pages, got ${i.pages}`);
    return `${d.name} title=${i.title} producer=${i.producer}`;
  });

  await run("merge: start again + re-add same file", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", [path.join(FIX, "three.pdf")]);
    const items = await page.locator("#fileList li").count();
    if (items !== 1) throw new Error(`expected 1 item, got ${items}`);
  });

  await run("merge: not a pdf -> error, button back", async () => {
    await page.goto(`${BASE}/tools/merge-pdf/`);
    await page.setInputFiles("#fileInput", [path.join(FIX, "not-a-pdf.pdf")]);
    await page.click("#processBtn");
    await page.locator("#toolMessage .alert-danger").waitFor();
    const text = await page.locator("#toolMessage").innerText();
    const enabled = await page.locator("#processBtn").isEnabled();
    if (!enabled) throw new Error("process button not re-enabled");
    return text.slice(0, 60);
  });

  await run("merge: after an error the bad file can be removed and the run repeated", async () => {
    await page.locator("#fileList li button").click();  // Remove is back
    await page.setInputFiles("#fileInput", [path.join(FIX, "three.pdf")]);
    await page.click("#processBtn");
    await download();
    const i = await inspect(); if (i.pages !== 3) throw new Error(`expected 3 pages, got ${i.pages}`);
  });

  await run("split: click thumbnails", async () => {
    await open("split-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await waitIdle();
    await page.locator("#pageGrid li").nth(1).click();
    await page.locator("#pageGrid li").nth(3).click();
    const val = await page.inputValue("#pages");
    if (val !== "2,4") throw new Error(`pages field = ${val}`);
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 2) throw new Error(`expected 2 pages, got ${i.pages}`);
    return d.name;
  });

  await run("split: typed range + out of range", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.fill("#pages", "1-999999999");
    const selected = await page.locator("#pageGrid li.selected").count();
    if (selected !== 3) throw new Error(`expected 3 selected, got ${selected}`);
    await page.fill("#pages", "9-12");
    await page.click("#processBtn");
    await page.locator("#toolMessage .alert-danger").waitFor();
    return (await page.locator("#toolMessage").innerText()).slice(0, 70);
  });

  await run("split: each page to zip", async () => {
    await page.fill("#pages", "1,3");
    await page.check("#splitEach");
    await page.click("#processBtn");
    const d = await download();
    if (d.buf.slice(0, 2).toString() !== "PK") throw new Error("not a zip");
    return `${d.name} ${d.buf.length}B`;
  });

  await run("rotate: all pages", async () => {
    await open("rotate-pdf-pages");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.selectOption("#rotationAngle", "180");
    const cls = await page.locator("#pageGrid li").first().getAttribute("class");
    if (!cls.includes("rotate-180")) throw new Error("no rotation preview");
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (String(i.rotations) !== "180,180,180") throw new Error("rotations " + i.rotations);
    return d.name;
  });

  await run("remove: pages 1-2", async () => {
    await open("remove-pdf-pages");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await waitIdle();
    await page.fill("#pages", "1-2");
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 3) throw new Error(`expected 3 pages, got ${i.pages}`);
    return d.name;
  });

  await run("remove: all pages refused", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.click("#selectAllBtn");
    await page.click("#processBtn");
    await page.locator("#toolMessage .alert-danger").waitFor();
    return (await page.locator("#toolMessage").innerText()).slice(0, 50);
  });

  await run("reorder: reverse", async () => {
    await open("reorder-pdf-pages");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.locator("#pageGrid canvas").first().waitFor();
    await page.click("#reverseBtn");
    const first = await page.locator("#pageGrid li").first().getAttribute("data-page-number");
    if (first !== "3") throw new Error("reverse failed");
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 3) throw new Error("page count");
    return d.name;
  });

  // Where the link on a page leads (as a page number), and how many page objects the file holds.
  const linkTarget = (from) => page.evaluate(async (from) => {
    const d = await PDFLib.PDFDocument.load(TrustPDF.download.bytes, { updateMetadata: false });
    const N = PDFLib.PDFName.of;
    const pages = d.getPages();
    const dest = pages[from - 1].node.lookup(N("Annots")).lookup(0).lookup(N("Dest"));
    let objects = 0;
    for (const [, obj] of d.context.enumerateIndirectObjects()) if (obj instanceof PDFLib.PDFDict && obj.get(N("Type")) === N("Page")) objects++;
    return { to: pages.findIndex((p) => p.ref.toString() === dest.get(0).toString()) + 1, objects, count: pages.length,
             fields: d.getForm().getFields().length, title: d.getTitle() || "" };
  }, from);

  await run("reorder: links, form fields and metadata survive", async () => {
    await open("reorder-pdf-pages");
    await page.setInputFiles("#fileInput", path.join(FIX, "redact-form.pdf"));
    await waitIdle();
    await page.click("#reverseBtn");
    await page.click("#processBtn");
    let d = await download();
    const fields = await page.evaluate(async () => (await PDFLib.PDFDocument.load(TrustPDF.download.bytes)).getForm().getFields().length);
    if (fields !== 2) throw new Error(`${fields} form fields, expected 2`);
    const text = await pageText(d.file);
    if (!/public/i.test(text[0]) || !/intro/i.test(text[2])) throw new Error("order " + JSON.stringify(text));

    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "redact.pdf"));
    await waitIdle();
    await page.click("#reverseBtn");
    await page.click("#processBtn");
    d = await download();
    const r = await linkTarget(3);  // the intro page is last now; its link leads to the secret page, now page 2
    if (r.to !== 2 || r.objects !== 3) throw new Error(JSON.stringify(r));
    return `link on page 3 -> page ${r.to}, ${fields} fields`;
  });

  await run("merge: links inside a merged file still lead to their page", async () => {
    await open("merge-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "three.pdf"), path.join(FIX, "redact.pdf")]);
    await page.click("#processBtn");
    await download();
    await needPdfLib();
    const r = await linkTarget(4);  // redact.pdf's page 1 is page 4; its link leads to its page 2, now page 5
    if (r.to !== 5 || r.count !== 6 || r.objects !== 6) throw new Error(JSON.stringify(r));
    return `link on page 4 -> page ${r.to}`;
  });

  await run("metadata viewer", async () => {
    await open("pdf-metadata-viewer");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await page.click("#processBtn");
    await page.locator("#metadataResult").waitFor({ state: "visible" });
    const text = await page.locator("#metadataResult").innerText();
    if (!text.includes("Fixture Producer")) throw new Error("producer overwritten: " + text.slice(0, 200));
    if (!text.includes("Present")) throw new Error("XMP not detected");
    if (!text.includes("Fixture Company")) throw new Error("custom Info entry not shown");
    return "producer preserved, XMP detected, custom entry shown";
  });

  await run("metadata editor: remove all (the default)", async () => {
    await open("pdf-metadata-editor");
    if (await page.locator("#pdfTitle").isVisible()) throw new Error("the fields show before Edit is chosen");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await waitIdle();
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect();
    if (i.title || i.author || i.producer || i.xmp) throw new Error("metadata still present " + JSON.stringify(i));
    // Not only unlinked: the XMP stream and the non-standard entries must be gone from the bytes.
    const left = allPdfText(d.buf).match(/Hidden XMP Author|Fixture (Author|Producer|Company)|CreationDate|ModDate/);
    if (left) throw new Error(`"${left[0]}" is still in the file`);
    return d.name;
  });

  await run("metadata editor: Clear all fields in edit mode", async () => {
    await page.goto("about:blank");  // a link with #edit from another page, not a jump within this one
    await page.goto(`${BASE}/tools/pdf-metadata-editor/#edit`, { waitUntil: "load" });
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await waitIdle();
    const title = await page.inputValue("#pdfTitle");
    if (title !== "Five Pages") throw new Error("title not prefilled: " + title);
    await page.click("#clearAllBtn");
    await page.click("#processBtn");
    await download();
    const i = await inspect();
    if (i.title || i.author || i.producer || i.xmp) throw new Error("metadata still present " + JSON.stringify(i));
    return "ok";
  });

  await run("metadata editor: changing the title keeps other entries and says so", async () => {
    await page.click("#startAgainBtn");
    await open("pdf-metadata-editor");
    await page.click("label[for=modeEdit]");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await waitIdle();
    await page.fill("#pdfTitle", "New Title");
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect();
    if (i.title !== "New Title" || i.author !== "Fixture Author") throw new Error(JSON.stringify(i));
    const all = allPdfText(d.buf);
    if (/Hidden XMP Author/.test(all)) throw new Error("the XMP stream is still in the file");
    if (!/Fixture Company/.test(all)) throw new Error("the custom entry was removed without being asked");
    const note = await page.locator("#toolMessage").innerText();
    if (!/1 other entry was kept/.test(note)) throw new Error("note: " + note);
    return d.name;
  });

  await run("remove metadata: one click takes out every kind of hidden data", async () => {
    await open("remove-pdf-metadata");
    await page.setInputFiles("#fileInput", path.join(FIX, "dirty.pdf"));
    await page.locator("#findings").waitFor({ state: "visible" });
    await waitIdle();
    const found = await page.locator("#findings").innerText();
    for (const expected of ["Dirty Author", "Dirty Company", "Hidden XMP Author", "Dirty Writer 9", "in 1 picture",
      "Reviewer Jane", "Page thumbnails", "Private application data", "1 unused object", "File identifier", "files attached"]) {
      if (!found.includes(expected)) throw new Error(`"${expected}" is not in the list: ${found.replace(/\s+/g, " ").slice(0, 400)}`);
    }
    await page.click("#processBtn");
    const d = await download();
    const all = allPdfText(d.buf);
    const left = all.match(/Dirty (Author|Company|Producer|Draft|Writer)|Hidden XMP Author|PHOTOXMPSECRET|SECRETCAM|SECRETCOMMENT|TRAILERSECRET|Exif|THUMBSECRET|AIPRIVATESECRET|ORPHANSECRET|Reviewer Jane|CreationDate|LastModified|PieceInfo|D1D2D3D4|\/ID\b|\/Metadata\b|\/Thumb\b/i);
    if (left) throw new Error(`"${left[0]}" is still in the file`);
    for (const kept of ["KEEP-THIS-COMMENT", "keepfieldname", "kept value", "KEEP-THIS-ATTACHMENT", "VISIBLE PAGE TEXT", "/Trapped"]) {
      if (!all.includes(kept)) throw new Error(`"${kept}" was removed, it must stay`);
    }
    const note = await page.locator("#toolMessage").innerText();
    if (!/Checked: the saved file has none left/.test(note)) throw new Error("note: " + note);
    // The photo is the same picture: it still decodes, at its size, with the red block where it was.
    const px = await page.evaluate(async () => {
      const doc = await PDFLib.PDFDocument.load(TrustPDF.download.bytes, { updateMetadata: false });
      const image = doc.context.enumerateIndirectObjects().map(([, o]) => o)
        .find((o) => o instanceof PDFLib.PDFRawStream && String(o.dict.get(PDFLib.PDFName.of("Filter"))) === "/DCTDecode");
      const bitmap = await createImageBitmap(new Blob([image.contents], { type: "image/jpeg" }), { imageOrientation: "none" });
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      const at = (x, y) => Array.from(canvas.getContext("2d").getImageData(x, y, 1, 1).data.slice(0, 3));
      return { w: bitmap.width, h: bitmap.height, red: at(50, 50), white: at(300, 150) };
    });
    if (px.w !== 400 || px.h !== 200 || px.red[0] < 180 || px.red[1] > 80 || px.white[1] < 200) throw new Error("photo changed: " + JSON.stringify(px));
    return d.name;
  });

  await run("remove metadata: comment names can be kept; a clean file says so", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "dirty.pdf"));
    await page.locator("#findings").waitFor({ state: "visible" });
    await waitIdle();
    await page.uncheck("#removeCommentAuthors");
    await page.click("#processBtn");
    const d = await download();
    const all = allPdfText(d.buf);
    if (!all.includes("Reviewer Jane")) throw new Error("the comment name was removed although the box was unticked");
    if (/Dirty Author|Hidden XMP Author|SECRETCAM/.test(all)) throw new Error("metadata still in the file");
    // The cleaned file, run through the tool again, has nothing left to find (bar the name that was kept).
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", d.file);
    await page.locator("#findings").waitFor({ state: "visible" });
    await waitIdle();
    const again = (await page.locator("#findingsList").innerText()).trim().split("\n").filter(Boolean);
    if (again.length !== 2 || !/Names on comments/.test(again[0])) throw new Error("found again: " + again.join(" | "));
    // Cleaned once more with the box ticked, nothing at all is left to find.
    await page.click("#processBtn");
    const d2 = await download();
    await open("remove-pdf-metadata");
    await page.setInputFiles("#fileInput", d2.file);
    await page.locator("#findings").waitFor({ state: "visible" });
    await waitIdle();
    const title = await page.locator("#findingsTitle").innerText();
    if (!/^Nothing found/.test(title) || (await page.locator("#findingsList dt").count())) throw new Error("clean file: " + title);
    return title;
  });

  await run("remove metadata: photos packed twice, JPEG 2000 and a damaged one", async () => {
    await open("remove-pdf-metadata");
    await page.setInputFiles("#fileInput", path.join(FIX, "hidden-pictures.pdf"));
    await page.locator("#findings").waitFor({ state: "visible" });
    await waitIdle();
    const found = await page.locator("#findings").innerText();
    if (!/in 3 pictures/.test(found)) throw new Error("list: " + found.replace(/\s+/g, " ").slice(0, 300));
    await page.click("#processBtn");
    const d = await download();
    const left = allPdfText(d.buf).match(/SECRETCAM|SECRETCOMMENT|TRAILERSECRET|SECRETJP2|PHOTOXMPSECRET|Exif/);
    if (left) throw new Error(`"${left[0]}" is still in the file`);
    const note = await page.locator("#toolMessage").innerText();
    if (!/1 picture is damaged or unusual and could not be checked/.test(note)) throw new Error("note: " + note);
    // All three pictures still show, in their colours.
    const b64 = d.buf.toString("base64");
    const p = await page.context().newPage();
    await p.goto(`${BASE}/tools/pdf-to-jpg/`);
    const px = await p.evaluate(async (data) => {
      const pdf = await TrustPDF.openWithPdfjs(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
      const { canvas } = await TrustPDF.renderPage(pdf, 1, 72);
      const at = (x, y) => Array.from(canvas.getContext("2d").getImageData(x, 842 - y, 1, 1).data.slice(0, 3));
      return [at(100, 780), at(100, 580), at(100, 350)];
    }, b64);
    await p.close();
    if (px[0][0] < 180 || px[0][1] > 80 || px[1][0] < 180 || px[1][1] > 80 || px[2][1] < 90 || px[2][0] > 60) throw new Error("pictures " + JSON.stringify(px));
    return d.name;
  });

  await run("pdf.js: JBIG2 scans show and text with a predefined character map is read", async () => {
    await open("pdf-to-text");
    const b64 = fs.readFileSync(path.join(FIX, "decoders.pdf")).toString("base64");
    const r = await page.evaluate(async (data) => {
      const pdf = await TrustPDF.openWithPdfjs(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
      const { canvas } = await TrustPDF.renderPage(pdf, 1, 72);
      const at = (x, y) => canvas.getContext("2d").getImageData(x, 842 - y, 1, 1).data[0];
      const content = await (await pdf.getPage(1)).getTextContent();
      return { black: at(150, 700), white: at(350, 700), text: content.items.map((i) => i.str).join("") };
    }, b64);
    if (r.black > 60 || r.white < 200 || r.text !== "\u65e5\u672c\u8a9e") throw new Error(JSON.stringify(r));
    return r.text;
  });

  await run("images to pdf (A4)", async () => {
    await open("images-to-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "photo.jpg"), path.join(FIX, "tall.png")]);
    await page.selectOption("#pageSize", "a4");
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 2) throw new Error("page count " + i.pages);
    return d.name;
  });

  await run("images to pdf: phone photo is upright and carries no EXIF, comment or trailer", async () => {
    await open("images-to-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "phone-photo.jpg")]);
    await page.click("#processBtn");
    const d = await download();
    const left = allPdfText(d.buf).match(/SECRETCAM|SECRETCOMMENT|TRAILERSECRET|Exif/);
    if (left) throw new Error(`"${left[0]}" is still in the file`);
    const size = await page.evaluate(async () => (await PDFLib.PDFDocument.load(TrustPDF.download.bytes)).getPage(0).getSize());
    if (size.width !== 200 || size.height !== 400) throw new Error(`page is ${size.width} x ${size.height}, expected 200 x 400`);
    // The red block is at the top left of the stored pixels: top right once upright.
    const b64 = d.buf.toString("base64");
    const p = await page.context().newPage();
    await p.goto(`${BASE}/tools/pdf-to-jpg/`);
    const px = await p.evaluate(async (data) => {
      const pdf = await TrustPDF.openWithPdfjs(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
      const { canvas } = await TrustPDF.renderPage(pdf, 1, 72);
      const at = (x, y) => Array.from(canvas.getContext("2d").getImageData(x, y, 1, 1).data.slice(0, 3));
      return { topRight: at(150, 50), topLeft: at(50, 50), bottomRight: at(150, 350) };
    }, b64);
    await p.close();
    const red = ([r, g, b]) => r > 180 && g < 80 && b < 80;
    if (!red(px.topRight) || red(px.topLeft) || red(px.bottomRight)) throw new Error("orientation " + JSON.stringify(px));
    return `${d.name} ${size.width}x${size.height}`;
  });

  await run("images to pdf: a photo with a damaged header is redrawn, without its hidden data", async () => {
    await open("images-to-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "odd-photo.jpg")]);
    await page.click("#processBtn");
    const d = await download();
    const left = allPdfText(d.buf).match(/SECRETCAM|SECRETCOMMENT|TRAILERSECRET/);
    if (left) throw new Error(`"${left[0]}" is still in the file`);
    return d.name;
  });

  await run("jpg to pdf landing page", async () => {
    await open("jpg-to-pdf");
    if ((await page.locator("h1").innerText()) !== "JPG to PDF Converter") throw new Error("heading");
    await page.setInputFiles("#fileInput", [path.join(FIX, "photo.jpg")]);
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 1) throw new Error("page count " + i.pages);
    return d.name;
  });

  await run("pdf to png landing page: PNG preselected", async () => {
    await open("pdf-to-png");
    if ((await page.inputValue("#imgFormat")) !== "png") throw new Error("format not preset");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.fill("#pages", "1");
    await page.click("#processBtn");
    const d = await download();
    if (d.buf.slice(1, 4).toString() !== "PNG") throw new Error("not a png");
    await page.click("#startAgainBtn");
    if ((await page.inputValue("#imgFormat")) !== "png") throw new Error("start again lost the preset");
    return d.name;
  });

  await run("redact: draw/remove box, find text, no leaks", async () => {
    await open("redact-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "redact.pdf"));
    await waitIdle();
    await page.locator("#previewCanvas").scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    const canvas = await page.locator("#previewCanvas").boundingBox();
    await page.mouse.move(canvas.x + 60, canvas.y + 200);
    await page.mouse.down();
    await page.mouse.move(canvas.x + 200, canvas.y + 260, { steps: 5 });
    await page.mouse.up();
    if ((await page.locator(".redact-box").count()) !== 1) throw new Error("drawn box missing");
    await page.locator(".redact-remove").dispatchEvent("pointerdown");
    if ((await page.locator(".redact-box").count()) !== 0) throw new Error("box not removed");

    await page.fill("#findText", "secret-account");
    await page.click("#findBtn");
    await waitIdle();
    const info = await page.locator("#redactInfo").innerText();
    if (!/1 area marked on page 2/.test(info)) throw new Error("find: " + info);
    await page.click("#findEmailsBtn");
    await waitIdle();
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 3) throw new Error("pages " + i.pages);
    const text = await pageText(d.file);
    if (!/Intro/.test(text[0]) || text[1].trim() !== "" || !/Public/.test(text[2])) throw new Error("text " + JSON.stringify(text));
    const everything = allPdfText(d.buf);
    if (/SECRET|jane\.doe|Fixture/.test(everything)) throw new Error("redacted text is still in the file");
    const pageObjects = (everything.match(/\/Type\s*\/Page(?!s)/g) || []).length;
    if (pageObjects !== 3) throw new Error(`${pageObjects} page objects in the file`);
    // The file is made: marking more now would show boxes that are not in it.
    const boxesBefore = await page.locator(".redact-box").count();
    await page.fill("#findText", "public");
    await page.locator("#findText").press("Enter");
    await page.waitForTimeout(300);
    if (!/already made/.test(await page.locator("#toolMessage").innerText())) throw new Error("marking after saving was not refused");
    if ((await page.locator(".redact-box").count()) !== boxesBefore) throw new Error("a box was added after saving");
    return `${d.name}; ${info}`;
  });

  await run("redact: shared resources do not carry a redacted page along", async () => {
    await open("redact-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "redact-shared.pdf"));
    await waitIdle();
    await page.fill("#findText", "shared-secret");
    await page.click("#findBtn");
    await waitIdle();
    const info = await page.locator("#redactInfo").innerText();
    if (!/1 area marked on page 2/.test(info)) throw new Error("find: " + info);
    await page.click("#processBtn");
    const d = await download();
    const text = await pageText(d.file);
    if (!/intro/i.test(text[0]) || text[1].trim() !== "" || !/public/i.test(text[2])) throw new Error("text " + JSON.stringify(text));
    if (/SHARED-SECRET|lee@example/.test(allPdfText(d.buf))) throw new Error("redacted text is still in the file");
    return d.name;
  });

  await run("redact: a button that lists a form field does not carry its value along", async () => {
    await open("redact-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "redact-form.pdf"));
    await waitIdle();
    await page.click("#nextPageBtn");
    await waitIdle();
    const box = await page.locator("#previewOverlay").boundingBox();
    await page.mouse.move(box.x + 20, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 20, box.y + box.height - 20, { steps: 4 });
    await page.mouse.up();
    await page.click("#processBtn");
    const d = await download();
    if (/FORM-SECRET|kim@example/.test(allPdfText(d.buf))) throw new Error("the form value of the redacted page is still in the file");
    return d.name;
  });

  // A link to a left-out page, a resource dictionary shared by all pages, or a button
  // whose action lists a form field of a left-out page, must not carry that page's
  // content into the saved file.
  for (const [tool, pages, label] of [["remove-pdf-pages", "2", "remove"], ["extract-pdf-pages", "1,3", "extract"], ["split-pdf", "1,3", "split"]]) {
    await run(`${label}: left-out page not in the file`, async () => {
      const names = [];
      for (const fixture of ["redact.pdf", "redact-shared.pdf", "redact-form.pdf"]) {
        await open(tool);
        await page.setInputFiles("#fileInput", path.join(FIX, fixture));
        await waitIdle();
        await page.fill("#pages", pages);
        await page.click("#processBtn");
        const d = await download();
        const text = await pageText(d.file);
        if (text.length !== 2 || !/intro/i.test(text[0]) || !/public/i.test(text[1])) throw new Error(`${fixture}: text ${JSON.stringify(text)}`);
        if (/SECRET|example\.(com|org)/.test(allPdfText(d.buf))) throw new Error(`${fixture}: the left-out page is still in the file`);
        names.push(d.name);
      }
      return names.join(", ");
    });
  }

  await run("remove: a link to a kept page still leads to it", async () => {
    await open("remove-pdf-pages");
    await page.setInputFiles("#fileInput", path.join(FIX, "redact.pdf"));
    await waitIdle();
    await page.fill("#pages", "3");
    await page.click("#processBtn");
    await download();
    const r = await page.evaluate(async () => {
      const d = await PDFLib.PDFDocument.load(TrustPDF.download.bytes);
      const pages = d.getPages();
      const link = pages[0].node.lookup(PDFLib.PDFName.of("Annots")).lookup(0);
      const dest = link.lookup(PDFLib.PDFName.of("Dest"));
      return { target: dest ? dest.get(0).toString() : null, page2: pages[1].ref.toString() };
    });
    if (r.target !== r.page2) throw new Error(`link points to ${r.target}, page 2 is ${r.page2}`);
    return "link -> page 2";
  });

  await run("remove: an old-style form without resources keeps the font it borrows from the page", async () => {
    await open("remove-pdf-pages");
    await page.setInputFiles("#fileInput", path.join(FIX, "redact-form.pdf"));
    await waitIdle();
    await page.fill("#pages", "2");
    await page.click("#processBtn");
    const d = await download();
    const fonts = await page.evaluate(async () => {
      const doc = await PDFLib.PDFDocument.load(TrustPDF.download.bytes);
      const group = doc.getPage(0).node.Resources().lookup(PDFLib.PDFName.of("Font"));
      return group.entries().map(([name]) => name.decodeText()).sort().join(",");
    });
    if (fonts !== "F1,F2") throw new Error(`page 1 fonts: ${fonts}`);
    const text = await pageText(d.file);
    if (!/legacy form text/.test(text[0])) throw new Error("text " + JSON.stringify(text));
    return "fonts " + fonts;
  });

  await run("compress: lossless or 'already small' warning", async () => {
    await open("compress-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await page.selectOption("#compressLevel", "lossless");
    await page.click("#processBtn");
    await Promise.race([
      page.locator("#downloadArea").waitFor({ state: "visible" }),
      page.locator("#toolMessage .alert-warning").waitFor(),
    ]);
    return (await page.locator("#toolMessage").innerText()).slice(0, 70);
  });

  await run("compress: balanced is the default; pictures shrink, text, link and mask stay", async () => {
    await open("compress-pdf");
    if ((await page.inputValue("#compressLevel")) !== "balanced") throw new Error("balanced is not the default level");
    await page.setInputFiles("#fileInput", path.join(FIX, "mixed.pdf"));
    await page.click("#processBtn");
    const d = await download();
    const before = fs.statSync(path.join(FIX, "mixed.pdf")).size;
    if (d.buf.length >= before * 0.5) throw new Error(`not much smaller: ${d.buf.length} of ${before}`);
    const text = await pageText(d.file);
    if (!/Balanced fixture text/.test(text[0])) throw new Error("text lost: " + JSON.stringify(text));
    const info = await page.evaluate(async () => {
      const { PDFDocument, PDFName, PDFRawStream } = PDFLib;
      const doc = await PDFDocument.load(TrustPDF.download.bytes, { updateMetadata: false });
      const name = (v) => (v && v.decodeText ? v.decodeText() : String(v));
      const images = doc.context.enumerateIndirectObjects()
        .filter(([, o]) => o instanceof PDFRawStream && name(o.dict.get(PDFName.of("Subtype"))) === "Image")
        .map(([, o]) => ({
          width: o.dict.get(PDFName.of("Width")).asNumber(),
          filter: name(o.dict.get(PDFName.of("Filter"))),
          space: name(o.dict.get(PDFName.of("ColorSpace"))),
          masked: o.dict.has(PDFName.of("SMask")),
        })).sort((a, b) => b.width - a.width);
      const annots = doc.getPage(0).node.Annots();
      const link = annots && annots.size() === 1 ? annots.lookup(0).get(PDFName.of("A")).toString() : "";
      return { images, link };
    });
    const [photo, picture, mask] = info.images;
    // Kept at 150 DPI for the largest it could be drawn on its page, turned to fit (842 pt = 1754 px).
    if (info.images.length !== 3 || photo.filter !== "DCTDecode" || photo.width !== 1754) throw new Error("photo " + JSON.stringify(info.images));
    if (picture.filter !== "DCTDecode" || picture.width !== 600 || !picture.masked) throw new Error("picture " + JSON.stringify(picture));
    if (mask.filter !== "FlateDecode" || mask.space !== "DeviceGray") throw new Error("mask " + JSON.stringify(mask));
    if (!/kept-link/.test(info.link)) throw new Error("link lost: " + info.link);
    // The result must still render with the same colours: the photo, and the masked picture near its opaque edge.
    const colours = await page.evaluate(async () => {
      const pdf = await TrustPDF.openWithPdfjs(TrustPDF.download.bytes.slice());
      const { canvas } = await TrustPDF.renderPage(pdf, 1, 36);
      const ctx = canvas.getContext("2d");
      return [[0.5, 0.3], [0.25, 0.81]].map(([x, y]) => Array.from(ctx.getImageData(Math.round(canvas.width * x), Math.round(canvas.height * y), 1, 1).data.slice(0, 3)));
    });
    const near = (got, want) => got.every((v, i) => Math.abs(v - want[i]) <= 30);
    if (!near(colours[0], [149, 134, 94]) || !near(colours[1], [97, 136, 165])) throw new Error("colours " + JSON.stringify(colours));
    return `${before}B -> ${d.buf.length}B, photo ${photo.width}px, colours ${JSON.stringify(colours)}`;
  });

  await run("compress: balanced on a scan keeps the pages and gets smaller", async () => {
    await open("compress-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "photo-heavy.pdf"));
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 2) throw new Error(`expected 2 pages, got ${i.pages}`);
    const before = fs.statSync(path.join(FIX, "photo-heavy.pdf")).size;
    if (d.buf.length >= before * 0.7) throw new Error(`not smaller: ${d.buf.length} of ${before}`);
    return `${before}B -> ${d.buf.length}B`;
  });

  await run("compress: balanced with nothing to gain says so", async () => {
    await open("compress-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await page.click("#processBtn");
    await Promise.race([
      page.locator("#downloadArea").waitFor({ state: "visible" }),
      page.locator("#toolMessage .alert-warning").waitFor(),
    ]);
    return (await page.locator("#toolMessage").innerText()).slice(0, 70);
  });

  await run("compress: strong (rasterize)", async () => {
    await open("compress-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "photo-heavy.pdf"));
    await page.selectOption("#compressLevel", "strong");
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 2) throw new Error(`expected 2 pages, got ${i.pages}`);
    const before = fs.statSync(path.join(FIX, "photo-heavy.pdf")).size;
    if (d.buf.length >= before) throw new Error(`not smaller: ${d.buf.length} >= ${before}`);
    return `${before}B -> ${d.buf.length}B`;
  });

  await run("pdf to jpg: two pages -> zip", async () => {
    await open("pdf-to-jpg");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.fill("#pages", "1,3");
    await page.click("#processBtn");
    const d = await download();
    if (d.buf.slice(0, 2).toString() !== "PK") throw new Error("not a zip");
    return `${d.name} ${d.buf.length}B`;
  });

  await run("pdf to png: one page -> png", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.selectOption("#imgFormat", "png");
    await page.fill("#pages", "2");
    await page.click("#processBtn");
    const d = await download();
    if (d.buf.slice(1, 4).toString() !== "PNG") throw new Error("not a png");
    return d.name;
  });

  // Names stored in a ZIP made by TrustPDF.Zip (stored, UTF-8 names), from its central directory.
  const zipNames = (buf) => {
    const names = [];
    for (let at = buf.indexOf("PK\x01\x02", 0, "latin1"); at >= 0; at = buf.indexOf("PK\x01\x02", at + 46, "latin1")) {
      names.push(buf.subarray(at + 46, at + 46 + buf.readUInt16LE(at + 28)).toString("utf8"));
    }
    return names;
  };
  const pageSizes = () => page.evaluate(async () =>
    (await PDFLib.PDFDocument.load(TrustPDF.download.bytes)).getPages().map((p) => { const s = p.getSize(); return `${Math.round(s.width)}x${Math.round(s.height)}`; }));

  await run("pdf to jpg: several PDFs -> one zip, a folder each", async () => {
    await open("pdf-to-jpg");
    await page.setInputFiles("#fileInput", [path.join(FIX, "three.pdf"), path.join(FIX, "two.pdf")]);
    await waitIdle();
    await page.waitForFunction(() => /2 PDFs, 5 pages/.test(document.getElementById("fileInfo").textContent));
    if (await page.locator("#pagesGroup").isVisible()) throw new Error("page field still shown for several PDFs");
    await page.selectOption("#imgDpi", "72");
    await page.click("#processBtn");
    const d = await download();
    const names = zipNames(d.buf);
    const want = ["three/three-page-1.jpg", "three/three-page-2.jpg", "three/three-page-3.jpg", "two/two-page-1.jpg", "two/two-page-2.jpg"];
    if (JSON.stringify(names) !== JSON.stringify(want)) throw new Error("zip holds " + JSON.stringify(names));
    // Back to one PDF: the page field returns.
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "two.pdf"));
    await waitIdle();
    if (!(await page.locator("#pagesGroup").isVisible())) throw new Error("page field missing for one PDF");
    return `${d.name}: ${names.length} images`;
  });

  await run("images to pdf: WebP, GIF and BMP", async () => {
    await open("images-to-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "web.webp"), path.join(FIX, "anim.gif"), path.join(FIX, "bitmap.bmp")]);
    await page.click("#processBtn");
    const d = await download();
    const sizes = await pageSizes();
    if (sizes.join(" ") !== "320x200 210x110 120x160") throw new Error("pages " + sizes.join(" "));
    return `${d.name} ${sizes.join(" ")}`;
  });

  await run("images to pdf: smaller file shrinks a large photo, upright, no EXIF", async () => {
    await open("images-to-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "big-photo.jpg"), path.join(FIX, "photo.jpg")]);
    await page.click("#processBtn");
    const original = await download();
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", [path.join(FIX, "big-photo.jpg"), path.join(FIX, "photo.jpg")]);
    await page.selectOption("#imageQuality", "reduce");
    await page.click("#processBtn");
    const d = await download();
    const sizes = await pageSizes();
    // 3000 x 2000 lying on its side: upright it is 2000 x 3000, reduced to 1333 x 2000. The small photo is untouched.
    if (sizes.join(" ") !== "1333x2000 640x480") throw new Error("pages " + sizes.join(" "));
    if (d.buf.length * 2 > original.buf.length) throw new Error(`not much smaller: ${original.buf.length} -> ${d.buf.length}`);
    if (/SECRETCAM|Exif/.test(allPdfText(d.buf))) throw new Error("EXIF is still in the file");
    const b64 = d.buf.toString("base64");
    const p = await page.context().newPage();
    await p.goto(`${BASE}/tools/pdf-to-jpg/`);
    const px = await p.evaluate(async (data) => {
      const pdf = await TrustPDF.openWithPdfjs(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
      const { canvas } = await TrustPDF.renderPage(pdf, 1, 7.2); // 133 x 200
      const at = (x, y) => Array.from(canvas.getContext("2d").getImageData(x, y, 1, 1).data.slice(0, 3));
      return { topRight: at(100, 50), topLeft: at(33, 50), bottomRight: at(100, 150) };
    }, b64);
    await p.close();
    const red = ([r, g, b]) => r > 160 && g < 90 && b < 90;
    if (!red(px.topRight) || red(px.topLeft) || red(px.bottomRight)) throw new Error("orientation " + JSON.stringify(px));
    return `${original.buf.length}B -> ${d.buf.length}B`;
  });

  await run("images to pdf: sort by name, then a PDF for each image", async () => {
    await open("images-to-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "scan 10.png")]);
    if (await page.locator("#sortFilesBtn").isVisible()) throw new Error("sort button shown for one file");
    await page.setInputFiles("#fileInput", [path.join(FIX, "scan 2.png"), path.join(FIX, "Scan 1.png")]);
    await page.click("#sortFilesBtn");
    await page.selectOption("#pdfOutput", "each");
    await page.click("#processBtn");
    const d = await download();
    const names = zipNames(d.buf);
    if (JSON.stringify(names) !== JSON.stringify(["Scan 1.pdf", "scan 2.pdf", "scan 10.pdf"])) throw new Error("zip holds " + JSON.stringify(names));
    if (await page.locator("#sortFilesBtn").isVisible()) throw new Error("sort button still shown after the run");
    return `${d.name}: ${names.join(", ")}`;
  });

  await run("images to pdf: a dropped folder is walked, in name order", async () => {
    await open("images-to-pdf");
    const files = ["scan 10.png", "scan 2.png", "Scan 1.png", "bitmap.bmp"].map((name) => ({ name, b64: fs.readFileSync(path.join(FIX, name)).toString("base64") }));
    await page.evaluate((list) => {
      // What a browser hands over when a folder is dropped: entries to walk, in no useful order.
      const fileEntry = ({ name, b64 }) => ({
        isFile: true, isDirectory: false, name,
        file: (ok) => ok(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name)),
      });
      const dirEntry = (name, children) => ({
        isFile: false, isDirectory: true, name,
        createReader: () => {
          const batches = [children.slice(0, 2), children.slice(2), []];
          return { readEntries: (ok) => ok(batches.shift()) };
        },
      });
      const junk = fileEntry({ name: ".DS_Store", b64: "" });
      const inner = dirEntry("more", [fileEntry(list[3])]);
      const folder = dirEntry("scans", [fileEntry(list[0]), junk, inner, fileEntry(list[1]), fileEntry(list[2])]);
      const event = new Event("drop", { bubbles: true, cancelable: true });
      event.dataTransfer = { files: [], items: [{ kind: "file", webkitGetAsEntry: () => folder }] };
      document.getElementById("dropZone").dispatchEvent(event);
    }, files);
    await page.waitForFunction(() => document.querySelectorAll("#fileList li").length === 4);
    const listed = await page.locator("#fileList li span").allInnerTexts();
    const order = listed.map((t) => t.replace(/ \(.*$/, "")).join(", ");
    if (order !== "bitmap.bmp, Scan 1.png, scan 2.png, scan 10.png") throw new Error("list order: " + order);
    if ((await page.locator("#toolMessage").innerText()).trim()) throw new Error("unexpected message: " + (await page.locator("#toolMessage").innerText()));
    await page.click("#processBtn");
    const d = await download();
    const sizes = await pageSizes();
    if (sizes.join(" ") !== "120x160 101x100 102x100 110x100") throw new Error("pages " + sizes.join(" "));
    return `${d.name} ${sizes.length} pages`;
  });

  await run("page numbers: page x of y, skip cover", async () => {
    await open("add-page-numbers");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await page.selectOption("#numberFormat", "pageOf");
    await page.fill("#pages", "2-5");
    await page.click("#processBtn");
    const d = await download();
    const text = await pageText(d.file);
    if (!text[1].includes("Page 1 of 4") || !text[4].includes("Page 4 of 4") || text[0].includes(" of ")) {
      throw new Error("numbers wrong: " + JSON.stringify(text));
    }
    return d.name;
  });

  await run("watermark: diagonal, real text", async () => {
    await open("watermark-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await page.fill("#wmText", "DRAFT copy");
    await page.click("#processBtn");
    const d = await download();
    const text = await pageText(d.file);
    if (!text.every((t) => t.includes("DRAFT copy"))) throw new Error("watermark missing");
    return d.name;
  });

  // Chinese, Arabic, emoji: no font on the site has them, so the browser draws the text
  // and it goes on each page as one transparent picture (no 0.8 MB Noto download).
  for (const [layout, wm] of [["diagonal", "草稿 机密"], ["top", "مسودة"], ["bottom", "Draft ✅ 下書き"]]) {
    await run(`watermark: ${layout}, drawn as a picture: ${wm}`, async () => {
      await open("watermark-pdf");
      await page.evaluate(() => { window.__errors = []; window.tpError = (c) => window.__errors.push(c); });
      const fonts = [];
      const watch = (r) => { if (/noto/i.test(r.url())) fonts.push(r.url()); };
      page.on("request", watch);
      await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
      await page.fill("#wmText", wm);
      await page.selectOption("#wmLayout", layout);
      if (layout !== "diagonal") await page.selectOption("#wmSize", "48");
      await page.click("#processBtn");
      const d = await download();
      page.off("request", watch);
      const errors = await page.evaluate(() => window.__errors);
      if (errors.length) throw new Error("errors " + errors);
      if (fonts.length) throw new Error("font downloaded " + fonts[0]);
      const info = await page.evaluate(async () => {
        const doc = await PDFLib.PDFDocument.load(TrustPDF.download.bytes);
        return doc.getPages().map((p) => {
          const res = p.node.Resources();
          const xo = res && res.lookup(PDFLib.PDFName.of("XObject"));
          if (!xo) return null;
          const img = xo.values().map((v) => doc.context.lookup(v)).find((o) => o.dict && String(o.dict.get(PDFLib.PDFName.of("Subtype"))) === "/Image");
          return img ? { w: img.dict.get(PDFLib.PDFName.of("Width")).asNumber(), smask: img.dict.has(PDFLib.PDFName.of("SMask")) } : null;
        });
      });
      if (info.length !== 3 || !info.every((i) => i && i.w > 200 && i.smask)) throw new Error("picture missing " + JSON.stringify(info));
      return `${d.name} ${d.buf.length}B, picture ${info[0].w}px wide`;
    });
  }

  await run("watermark: č, š, ž and Cyrillic use the embedded font", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await page.fill("#wmText", "Osnutek čšž Тест");
    await page.click("#processBtn");
    const d = await download();
    const text = await pageText(d.file);
    if (!text.every((t) => t.includes("Osnutek čšž Тест"))) throw new Error("text missing: " + text[0].slice(0, 80));
    return `${d.name} ${d.buf.length}B`;
  });

  await run("pdf to text", async () => {
    await open("pdf-to-text");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await page.click("#processBtn");
    const d = await download();
    const text = d.buf.toString();
    if (!text.includes("Page 3") || !text.includes("--- Page 2 ---")) throw new Error(text.slice(0, 100));
    return `${d.name} ${text.length} chars`;
  });

  await run("compare: side by side, words marked", async () => {
    await open("compare-pdf");
    await page.evaluate(() => { window.__errors = []; window.tpError = (c) => window.__errors.push(c); });
    await page.setInputFiles("#fileInput", path.join(FIX, "compare-a.pdf"));
    // Only the first file chosen: the button asks for the second one, without an error.
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null),
      page.click("#processBtn"),
    ]);
    if (!chooser) throw new Error("the button did not open the picker for the second file");
    if (chooser.element && (await chooser.element().getAttribute("id")) !== "fileInputB") throw new Error("wrong picker");
    if (await page.locator("#toolMessage .alert-danger").count()) throw new Error("showed an error");
    await chooser.setFiles(path.join(FIX, "compare-b.pdf"));
    await page.check("#ignoreCase");
    await page.click("#processBtn");
    const d = await download();

    const rows = (cls) => page.locator(`#compareTable tr.${cls}`);
    const changed = await rows("cmp-changed").allInnerTexts();
    if (changed.length !== 1 || !changed[0].includes("900") || !changed[0].includes("950")) throw new Error("changed rows: " + JSON.stringify(changed));
    const del = await page.locator("#compareTable tr.cmp-changed del").allInnerTexts();
    const ins = await page.locator("#compareTable tr.cmp-changed ins").allInnerTexts();
    if (del.join("|") !== "900" || ins.join("|") !== "950") throw new Error(`marks: ${del} / ${ins}`);
    const removed = await rows("cmp-removed").allInnerTexts();
    const added = await rows("cmp-added").allInnerTexts();
    if (removed.length !== 1 || !removed[0].includes("Pets are not allowed")) throw new Error("removed: " + JSON.stringify(removed));
    if (added.length !== 1 || !added[0].includes("electricity")) throw new Error("added: " + JSON.stringify(added));
    // With case ignored "Signed in LJUBLJANA" is not a difference; unchanged lines are folded away.
    const summary = await page.locator("#compareSummary").innerText();
    if (!/^1 line changed, 1 line removed, 1 line added\. 12 lines unchanged\.$/.test(summary)) throw new Error("summary: " + summary);
    if ((await rows("cmp-same").count()) !== 7 || (await rows("cmp-gap").count()) !== 1) {
      throw new Error(`context: ${await rows("cmp-same").count()} same, ${await rows("cmp-gap").count()} gaps`);
    }
    const html = d.buf.toString();
    if (!d.name.endsWith("-comparison.html") || !html.includes("<del>900</del>") || !html.includes("<ins>950</ins>")) throw new Error("report: " + d.name);
    if (html.includes("Clause 5")) throw new Error("report shows lines the page hides");
    if (/<script|https?:\/\//.test(html)) throw new Error("report must be plain and self-contained");

    // "Show unchanged lines" redraws the table and the saved report with everything in.
    await page.check("#showAll");
    if ((await rows("cmp-same").count()) !== 12 || (await rows("cmp-gap").count())) throw new Error("show all");
    const page2 = await page.locator("#compareTable tr", { hasText: "Landlord and tenant" }).locator("td.cmp-page").allInnerTexts();
    if (page2.join(",") !== "2,2") throw new Error("page column: " + page2);
    const full = await download();
    if (!full.buf.toString().includes("Clause 5")) throw new Error("full report lacks unchanged lines");

    // Start again clears both boxes and the options; with case counted, the second page differs too.
    await page.click("#startAgainBtn");
    if (await page.locator("#compareResult").isVisible()) throw new Error("result still shown");
    if (!(await page.locator("#dropZoneB").innerText()).includes("Drop the changed one")) throw new Error("second box not reset");
    await page.setInputFiles("#fileInput", path.join(FIX, "compare-a.pdf"));
    await page.setInputFiles("#fileInputB", path.join(FIX, "compare-b.pdf"));
    if (await page.isChecked("#ignoreCase")) throw new Error("options not reset");
    await page.click("#processBtn");
    await page.locator("#downloadArea").waitFor({ state: "visible" });
    if ((await rows("cmp-changed").count()) !== 2) throw new Error("case not compared");
    const errors = await page.evaluate(() => window.__errors);
    if (errors.length) throw new Error("reported errors: " + errors);
    return `${d.name}: ${summary}`;
  });

  await run("compare: hostile file names and text stay text in the saved report", async () => {
    await open("compare-pdf");
    await page.evaluate(() => { window.__pwned = 0; });
    // A file name is the one thing in the report an attacker who sends a PDF fully controls.
    const evil = `'"><img src=x onerror=window.__pwned=1><script>window.__pwned=1</script>&amp;`;
    await page.setInputFiles("#fileInput", { name: evil + ".pdf", mimeType: "application/pdf", buffer: fs.readFileSync(path.join(FIX, "compare-a.pdf")) });
    await page.setInputFiles("#fileInputB", { name: "...pdf", mimeType: "application/pdf", buffer: fs.readFileSync(path.join(FIX, "compare-b.pdf")) });
    await page.click("#processBtn");
    const d = await download();
    const html = d.buf.toString();
    if (/<img|<script|onerror=window\.__pwned=1>/.test(html.replace(/&lt;[^<]*/g, ""))) throw new Error("file name reached the report as HTML");
    if (!html.includes("&lt;img src=x onerror=window.__pwned=1&gt;&lt;script&gt;")) throw new Error("file name is not shown escaped");
    if (!html.includes(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`)) throw new Error("report has no policy of its own");
    if (await page.evaluate(() => window.__pwned)) throw new Error("the page ran code from a file name");
    if (await page.locator("#compareTable img, #compareTable script, #dropZone img, #dropZone script").count()) throw new Error("file name became elements on the page");
    // Opened like a visitor would: the report runs nothing.
    const report = await page.context().newPage();
    await report.setContent(html);
    const ran = await report.evaluate(() => window.__pwned === 1 || document.querySelectorAll("img, script").length);
    await report.close();
    if (ran) throw new Error("the saved report holds active content");
    // A name of dots only must not turn into ".." (a folder name inside a ZIP that points outside it).
    const names = await page.evaluate(() => ["...pdf", "..", ". . .pdf", "..\\..\\x.pdf", "a\u202egnp.pdf"].map((n) => TrustPDF.makeFilename(n, "", "x")));
    if (names.some((n) => n.startsWith(".") || /[\\/\u202e]/.test(n))) throw new Error("unsafe names: " + JSON.stringify(names));
    if (d.name.startsWith(".")) throw new Error("download name: " + d.name);
    return `${d.name}; ${names.join(" ")}`;
  });

  await run("compare: same text, scans, engine", async () => {
    await open("compare-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "compare-a.pdf"));
    await page.setInputFiles("#fileInputB", path.join(FIX, "compare-a.pdf"));
    await page.click("#processBtn");
    await page.locator("#downloadArea").waitFor({ state: "visible" });
    const same = await page.locator("#compareSummary").innerText();
    if (!same.startsWith("No differences")) throw new Error("identical files: " + same);

    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "compare-a.pdf"));
    await page.setInputFiles("#fileInputB", path.join(FIX, "scan.pdf"));
    await page.click("#processBtn");
    const alert = page.locator("#toolMessage .alert-danger");
    await alert.waitFor();
    if (!(await alert.innerText()).includes("scan.pdf")) throw new Error("does not name the file: " + (await alert.innerText()));
    if ((await alert.locator("a").getAttribute("href")) !== "/tools/ocr-pdf/") throw new Error("no OCR link");
    // A failed run hands both boxes back.
    if (await page.locator("#dropZoneB.is-busy").count()) throw new Error("second box left locked");

    // The diff itself: every script must rebuild b from a, also past the size where the search gives up.
    const bad = await page.evaluate(() => {
      const check = (a, b) => {
        const ops = TrustPDF.compare.diff(a, b);
        const left = ops.filter((o) => o.t !== "+").map((o) => a[o.a]);
        const right = ops.filter((o) => o.t !== "-").map((o) => b[o.b]);
        const equalOk = ops.every((o) => o.t !== "=" || a[o.a] === b[o.b]);
        return equalOk && left.join("\n") === a.join("\n") && right.join("\n") === b.join("\n") ? ops.filter((o) => o.t !== "=").length : -1;
      };
      let seed = 7;
      const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
      const failures = [];
      for (let round = 0; round < 300; round++) {
        const a = Array.from({ length: rnd(40) }, () => "w" + rnd(6));
        const b = a.filter(() => rnd(4)).flatMap((w) => (rnd(5) ? [w] : [w, "n" + rnd(6)]));
        if (check(a, b) < 0) failures.push(`round ${round}`);
      }
      if (check(["a", "b", "c"], ["a", "x", "c"]) !== 2) failures.push("one line replaced");
      if (check(["a", "b"], ["a", "b"]) !== 0) failures.push("equal");
      const big = Array.from({ length: 4000 }, (_, i) => "same " + (i % 3));
      const other = Array.from({ length: 4000 }, (_, i) => "other " + (i % 3));
      if (check(big, other) !== 8000) failures.push("gives up cleanly");
      const long = Array.from({ length: 30000 }, (_, i) => "line " + i);
      const edited = long.slice(); edited.splice(15000, 1, "new"); edited.splice(100, 0, "extra");
      const t = performance.now();
      if (check(long, edited) !== 3) failures.push("long document");
      if (performance.now() - t > 3000) failures.push("long document is slow");
      return failures;
    });
    if (bad.length) throw new Error("diff: " + bad.join(", "));
    return "identical ok, scan named with OCR link, diff verified";
  });

  await run("protect: encrypt + unlock round trip", async () => {
    await open("protect-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.fill("#userPassword", "secret1");
    await page.fill("#userPassword2", "secret1");
    await page.uncheck("#allowPrint");
    await page.click("#processBtn");
    const d = await download();
    if (!d.buf.includes("/Encrypt")) throw new Error("not encrypted");
    // unlock with wrong password, then right one
    await open("unlock-pdf");
    await page.setInputFiles("#fileInput", d.file);
    await waitIdle();
    const info = await page.locator("#fileInfo").innerText();
    if (!/needs a password/.test(info)) throw new Error("password not detected: " + info);
    await page.fill("#pdfPassword", "nope");
    await page.click("#processBtn");
    await page.locator("#toolMessage .alert-danger").waitFor();
    const err = await page.locator("#toolMessage").innerText();
    await page.fill("#pdfPassword", "secret1");
    await page.click("#processBtn");
    const u = await download();
    if (u.buf.includes("/Encrypt")) throw new Error("still encrypted");
    const i = await inspect(); if (i.pages !== 3) throw new Error("pages " + i.pages);
    return `${d.name} -> ${u.name}; wrong pw: ${err.slice(0, 40)}`;
  });

  await run("merge: a password-protected file links to Unlock PDF", async () => {
    await open("merge-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "three.pdf"), path.join(OUT, "three-protected.pdf")]);
    await page.click("#processBtn");
    await page.locator("#toolMessage .alert-danger").waitFor();
    const href = await page.locator("#toolMessage .alert-danger a").getAttribute("href");
    if (href !== "/tools/unlock-pdf/") throw new Error("link: " + href);
    return href;
  });

  await run("merge: a damaged file pdf-lib cannot read is repaired", async () => {
    await open("merge-pdf");
    await page.setInputFiles("#fileInput", [path.join(FIX, "three.pdf"), path.join(FIX, "damaged-pages.pdf")]);
    await page.click("#processBtn");
    await download();
    const i = await inspect(); if (i.pages !== 6) throw new Error(`expected 6 pages, got ${i.pages}`);
    return "6 pages";
  });

  await run("merge: a page tree pdf-lib cannot walk is rebuilt", async () => {
    await open("merge-pdf");
    await page.evaluate(() => { window.__errors = []; window.tpError = (c) => window.__errors.push(c); });
    await page.setInputFiles("#fileInput", [path.join(FIX, "wrong-parent.pdf"), path.join(FIX, "three.pdf")]);
    await page.click("#processBtn");
    const d = await download();
    const errors = await page.evaluate(() => window.__errors);
    if (errors.length) throw new Error("errors " + errors);
    const i = await inspect(); if (i.pages !== 6) throw new Error(`expected 6 pages, got ${i.pages}`);
    const text = await pageText(d.file);
    if (!text[0].includes("Page 1") || !text[3].includes("Page 1")) throw new Error(JSON.stringify(text));
    return "6 pages";
  });

  await run("rotate: a page tree pdf-lib cannot walk is rebuilt", async () => {
    await open("rotate-pdf-pages");
    await page.setInputFiles("#fileInput", path.join(FIX, "wrong-parent.pdf"));
    await waitIdle();
    await page.click("#processBtn");
    await download();
    const i = await inspect(); if (i.pages !== 3) throw new Error(`expected 3 pages, got ${i.pages}`);
    return "3 pages";
  });

  await run("pdf to text: a scan says so and links to OCR", async () => {
    await open("pdf-to-text");
    await page.setInputFiles("#fileInput", path.join(FIX, "scan.pdf"));
    await page.click("#processBtn");
    await page.locator("#toolMessage .alert-danger").waitFor();
    const href = await page.locator("#toolMessage .alert-danger a").getAttribute("href");
    if (href !== "/tools/ocr-pdf/") throw new Error("link: " + href);
    return href;
  });

  await run("crop: margins typed", async () => {
    await open("crop-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.locator("#cropBox").waitFor({ state: "visible" });
    await page.fill("#marginTop", "20");
    await page.fill("#marginLeft", "10");
    await page.click("#processBtn");
    const d = await download();
    const box = await page.evaluate(async () => {
      const doc = await PDFLib.PDFDocument.load(TrustPDF.download.bytes, { updateMetadata: false });
      const b = doc.getPage(0).getCropBox(); return [b.x, b.y, b.width, b.height].map((v) => Math.round(v));
    });
    // page is 595x842 pt; left 10mm = 28pt, top 20mm = 57pt
    if (Math.abs(box[0] - 28) > 2 || Math.abs(box[3] - (842 - 57)) > 2) throw new Error("cropbox " + box);
    return `${d.name} cropbox=${box}`;
  });

  await run("crop: auto-trim + drag", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.locator("#cropBox").waitFor({ state: "visible" });
    await page.click("#autoTrimBtn");
    const after = await page.inputValue("#marginBottom");
    if (!(Number(after) > 5)) throw new Error("auto-trim did nothing: " + after);
    await page.click("#resetCropBtn");
    await page.locator("#previewCanvas").scrollIntoViewIfNeeded();
    await page.waitForTimeout(400); // let the scroll settle before reading positions
    const canvas = await page.locator("#previewCanvas").boundingBox();
    // Start well below the top edge: after scrolling, the sticky site header can cover the first 70 px of the canvas.
    await page.mouse.move(canvas.x + 50, canvas.y + 150);
    await page.mouse.down();
    await page.mouse.move(canvas.x + 250, canvas.y + 400, { steps: 5 });
    await page.mouse.up();
    const w = await page.locator("#cropBox").boundingBox();
    if (Math.abs(w.width - 200) > 3) throw new Error("drag width " + w.width);
    return `auto-trim bottom=${after}mm, drag ok`;
  });

  await run("sign: typed signature on last page + date", async () => {
    await open("sign-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.click('label[for="sigModeType"]');
    await page.fill("#typedName", "Martin Test");
    await page.locator("#signatureOverlay").waitFor({ state: "visible" });
    await page.locator("#previewCanvas").scrollIntoViewIfNeeded();
    await page.waitForTimeout(400); // let the scroll settle before reading positions
    const canvas = await page.locator("#previewCanvas").boundingBox();
    await page.mouse.move(canvas.x + 150, canvas.y + 400);
    await page.mouse.down();
    await page.mouse.move(canvas.x + 300, canvas.y + 500, { steps: 5 });
    await page.mouse.up();
    await page.check("#addDate");
    await page.click("#processBtn");
    const d = await download();
    const info = await page.evaluate(async () => {
      const doc = await PDFLib.PDFDocument.load(TrustPDF.download.bytes, { updateMetadata: false });
      const p = doc.getPage(2);
      return { pages: doc.getPageCount(), hasXObject: p.node.Resources().has(PDFLib.PDFName.of("XObject")), p1: doc.getPage(0).node.Resources().has(PDFLib.PDFName.of("XObject")) };
    });
    if (info.pages !== 3 || !info.hasXObject || info.p1) throw new Error(JSON.stringify(info));
    const text = await pageText(d.file);
    if (!/\d{4}/.test(text[2])) throw new Error("date missing: " + text[2]);
    return `${d.name} date='${text[2].slice(0, 30)}'`;
  });

  await run("sign: drawn signature on every page", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await waitIdle();
    await page.click('label[for="sigModeDraw"]');
    await page.locator("#signaturePad").scrollIntoViewIfNeeded();
    const pad = await page.locator("#signaturePad").boundingBox();
    await page.mouse.move(pad.x + 30, pad.y + 90);
    await page.mouse.down();
    await page.mouse.move(pad.x + 200, pad.y + 40, { steps: 8 });
    await page.mouse.move(pad.x + 300, pad.y + 120, { steps: 8 });
    await page.mouse.up();
    await page.locator("#signatureOverlay").waitFor({ state: "visible" });
    await page.check("#allPages");
    await page.click("#processBtn");
    const d = await download();
    const n = await page.evaluate(async () => {
      const doc = await PDFLib.PDFDocument.load(TrustPDF.download.bytes, { updateMetadata: false });
      return doc.getPages().filter((p) => p.node.Resources().has(PDFLib.PDFName.of("XObject"))).length;
    });
    if (n !== 3) throw new Error("signed pages " + n);
    return d.name;
  });

  await run("ocr: scan -> searchable pdf", async () => {
    await open("ocr-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "scan.pdf"));
    await waitIdle();
    await page.click("#processBtn");
    await page.locator("#downloadArea").waitFor({ state: "visible", timeout: 180000 });
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#downloadBtn")]);
    const file = path.join(OUT, dl.suggestedFilename());
    await dl.saveAs(file);
    const preview = await page.inputValue("#textPreview");
    if (!/quick\s+brown\s+fox/i.test(preview)) throw new Error("preview: " + preview.slice(0, 80));
    const text = await pageText(file);
    if (!/quick\s+brown\s+fox/i.test(text[0])) throw new Error("no text layer: " + text[0].slice(0, 80));
    return `${dl.suggestedFilename()} text layer ok`;
  });

  await run("pdf to word: editable text", async () => {
    await open("pdf-to-word");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await page.click("#processBtn");
    const d = await download();
    if (d.buf.slice(0, 2).toString() !== "PK") throw new Error("not a zip/docx");
    const unz = require("child_process").execSync(`python3 -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); z.testzip(); print(z.read('word/document.xml').decode()[:4000])" "${d.file}"`).toString();
    if (!unz.includes("Page 1") || !unz.includes("Page 5") || (unz.match(/w:type="page"/g) || []).length !== 4) throw new Error("docx content: " + unz.slice(0, 200));
    return `${d.name} ${d.buf.length}B`;
  });

  await run("pdf to word: page images", async () => {
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await page.selectOption("#wordMode", "images");
    await page.click("#processBtn");
    const d = await download();
    const names = require("child_process").execSync(`python3 -c "import zipfile,sys; print(' '.join(zipfile.ZipFile(sys.argv[1]).namelist()))" "${d.file}"`).toString();
    if (!names.includes("word/media/image3.jpg")) throw new Error(names);
    return d.name;
  });

  await run("pdf to word: pictures kept in place in editable text", async () => {
    await page.click("#startAgainBtn");
    await page.selectOption("#wordMode", "text");
    await page.setInputFiles("#fileInput", path.join(FIX, "dirty.pdf"));
    await page.click("#processBtn");
    const d = await download();
    const out = require("child_process").execSync(`python3 -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print(' '.join(z.namelist())); print(z.read('word/document.xml').decode())" "${d.file}"`).toString();
    if (!out.includes("word/media/image1.jpg")) throw new Error("no picture: " + out.slice(0, 300));
    const text = out.indexOf("VISIBLE PAGE TEXT");
    const pic = out.indexOf("<w:drawing>");
    if (text < 0 || pic < text) throw new Error(`order: text at ${text}, picture at ${pic}`);
    return d.name;
  });

  await run("extract pages: 2-3 into a new PDF", async () => {
    await open("extract-pdf-pages");
    await page.setInputFiles("#fileInput", path.join(FIX, "five pages.pdf"));
    await waitIdle();
    await page.fill("#pages", "2-3");
    await page.click("#processBtn");
    const d = await download();
    const i = await inspect(); if (i.pages !== 2) throw new Error(`expected 2 pages, got ${i.pages}`);
    return d.name;
  });

  await run("fill form: text (č), checkbox, dropdown, radio", async () => {
    await open("fill-pdf-form");
    // Build a small fillable form with pdf-lib in the page and keep it as a fixture.
    const b64 = await page.evaluate(async () => {
      const d = await PDFLib.PDFDocument.create();
      const p1 = d.addPage([595, 842]);
      const p2 = d.addPage([595, 842]);
      const f = d.getForm();
      f.createTextField("applicant.full_name").addToPage(p1, { x: 72, y: 700, width: 300, height: 24 });
      const country = f.createDropdown("country");
      country.addOptions(["Slovenia", "Austria"]);
      country.addToPage(p1, { x: 72, y: 640, width: 200, height: 24 });
      f.createCheckBox("agree").addToPage(p2, { x: 72, y: 600, width: 16, height: 16 });
      const size = f.createRadioGroup("size");
      size.addOptionToPage("S", p2, { x: 72, y: 500, width: 16, height: 16 });
      size.addOptionToPage("M", p2, { x: 100, y: 500, width: 16, height: 16 });
      const bytes = await d.save();
      let s = ""; bytes.forEach((b) => { s += String.fromCharCode(b); });
      return btoa(s);
    });
    fs.writeFileSync(path.join(FIX, "form.pdf"), Buffer.from(b64, "base64"));
    await page.setInputFiles("#fileInput", path.join(FIX, "form.pdf"));
    await page.locator("#formFields:not(.d-none)").waitFor();
    const headings = await page.locator(".form-fields-page").allTextContents();
    if (headings.join(",") !== "Page 1,Page 2") throw new Error("page headings: " + headings);
    const labels = await page.locator("#formFieldList label").allInnerTexts();
    if (labels.join(",") !== "Full name,Country,Agree,Size") throw new Error("labels: " + labels);
    await page.fill("#formFieldList input[type=text]", "Žiga Čuk");
    await page.locator("#formFieldList select").nth(0).selectOption("Austria");
    await page.check("#formFieldList input[type=checkbox]");
    await page.locator("#formFieldList select").nth(1).selectOption("M");
    await page.click("#processBtn");
    const d = await download();
    const got = await page.evaluate(async () => {
      const f = (await PDFLib.PDFDocument.load(TrustPDF.download.bytes)).getForm();
      return [f.getTextField("applicant.full_name").getText(), f.getDropdown("country").getSelected()[0],
              f.getCheckBox("agree").isChecked(), f.getRadioGroup("size").getSelected()];
    });
    if (JSON.stringify(got) !== JSON.stringify(["Žiga Čuk", "Austria", true, "M"])) throw new Error(JSON.stringify(got));
    return `${d.name} ${JSON.stringify(got)}`;
  });

  await run("flatten pdf: fields become page content", async () => {
    await open("flatten-pdf");
    if (!(await page.isChecked("#flattenForm"))) throw new Error("flatten not preset");
    await page.setInputFiles("#fileInput", path.join(OUT, "form-filled.pdf"));
    await page.locator("#formFields:not(.d-none)").waitFor();
    const value = await page.inputValue("#formFieldList input[type=text]");
    if (value !== "Žiga Čuk") throw new Error("existing value not shown: " + value);
    await page.click("#processBtn");
    const d = await download();
    const fields = await page.evaluate(async () => (await PDFLib.PDFDocument.load(TrustPDF.download.bytes)).getForm().getFields().length);
    if (fields !== 0) throw new Error(`${fields} fields left`);
    const text = (await pageText(d.file)).join(" ");
    if (!text.includes("Žiga Čuk") || !text.includes("Austria")) throw new Error("text not on the page: " + text);
    return d.name;
  });

  /* ----- Files that once came out wrong (review of 2026-12-22) ----- */

  const read = (file) => fs.readFileSync(path.join(FIX, file)).toString("base64");
  const fail = (what) => { throw new Error(typeof what === "string" ? what : JSON.stringify(what)); };
  const message = () => page.locator("#toolMessage").innerText();

  await run("fill form: answers already in the file survive, export values are stored", async () => {
    await open("fill-pdf-form");
    await page.setInputFiles("#fileInput", path.join(FIX, "prefilled-form.pdf"));
    await page.locator("#formFields").waitFor({ state: "visible" });
    const values = () => page.evaluate(async () => {
      const form = (await PDFLib.PDFDocument.load(TrustPDF.download.bytes)).getForm();
      const raw = (name) => { const v = form.getField(name).acroField.dict.lookup(PDFLib.PDFName.of("V")); return v ? v.decodeText() : null; };
      return [raw("country"), raw("colour"), raw("agree")].join("|");
    });
    await page.click("#processBtn");
    await download();
    const untouched = await values();
    if (untouched !== "SI|Own purple|No") fail(untouched);
    await page.click("#startAgainBtn");
    await page.setInputFiles("#fileInput", path.join(FIX, "prefilled-form.pdf"));
    await page.locator("#formFields").waitFor({ state: "visible" });
    await page.getByLabel("Country").selectOption("Austria");
    await page.getByLabel("Colour").fill("My green");
    await page.getByLabel("Agree").selectOption("Yes");
    await page.click("#processBtn");
    await download();
    const changed = await values();
    if (changed !== "AT|My green|Yes") fail(changed);
    return `${untouched} -> ${changed}`;
  });

  await run("flatten pdf: keeps the answers' look, leaves hidden fields out", async () => {
    await open("flatten-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "prefilled-form.pdf"));
    await page.locator("#formFields").waitFor({ state: "visible" });
    await page.click("#processBtn");
    const d = await download();
    const text = (await pageText(d.file)).join(" ");
    if (!/Slovenia/.test(text) || !/Own purple/.test(text) || /HIDDEN/.test(text)) fail(text);
    if (/HIDDEN NOTE/.test(allPdfText(d.buf))) fail("the hidden field is still in the file");
    return text;
  });

  const docxParagraphs = async (fixture) => {
    await open("pdf-to-word");
    await page.setInputFiles("#fileInput", path.join(FIX, fixture));
    await page.click("#processBtn");
    const xml = (await download()).buf.toString("utf8");  // stored, not compressed
    return (xml.match(/<w:p>.*?<\/w:p>/g) || []).map((p) => ({ text: p.replace(/<[^>]+>/g, ""), bold: p.includes("<w:b/>") }));
  };
  await run("pdf to word: a page stored sideways keeps its reading order", async () => {
    const text = (await docxParagraphs("sideways.pdf")).map((p) => p.text).join(" ");
    if (!/Sideways title.*number 1 .*number 2 .*number 5 /.test(text)) fail(text);
    return text.slice(0, 60);
  });
  await run("pdf to word: columns are read one after the other, bold is kept", async () => {
    const parts = await docxParagraphs("columns.pdf");
    const text = parts.map((p) => p.text).join(" ");
    if (!/Left column line 8.*Right column line 1 /.test(text)) fail(text);
    if (!parts[0].bold || parts[1].bold) fail("bold: " + JSON.stringify(parts));
    return "ok";
  });

  await run("redact: finds words split over fonts and covers every letter", async () => {
    await open("redact-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "split-words.pdf"));
    await page.locator("#previewWrapper").waitFor({ state: "visible" });
    await waitIdle();
    const marked = async (query) => {
      await page.click("#clearAllBtn");
      await page.fill("#findText", query);
      await page.click("#findBtn");
      await page.locator("#toolMessage", { hasText: "Marked 1 new match" }).waitFor({ timeout: 5000 });
      return page.evaluate(() => {
        const scale = document.querySelector("#previewCanvas").getBoundingClientRect().width / 595;
        const boxes = [...document.querySelectorAll(".redact-box")].map((el) => [parseFloat(el.style.left), parseFloat(el.style.left) + parseFloat(el.style.width)]);
        return [Math.min(...boxes.map((b) => b[0])) / scale, Math.max(...boxes.map((b) => b[1])) / scale];
      });
    };
    // Where the words really are, from the widths of the standard fonts.
    const real = await page.evaluate(async () => {
      const doc = await PDFLib.PDFDocument.create();
      const r = await doc.embedFont("Helvetica");
      const b = await doc.embedFont("Helvetica-Bold");
      const w = (font, text) => font.widthOfTextAtSize(text, 12);
      const name = 60 + w(r, "illi illi illi ");
      const smith = name + w(r, "Jo") + w(b, "hn ");
      const mail = smith + w(r, "Smith WWWWWWWW at ");
      return { "John Smith": [name, smith + w(r, "Smith")], "john.smith@example.com": [mail, mail + w(r, "john.sm") + w(b, "ith@example.") + w(r, "com")] };
    });
    for (const [query, [from, to]] of Object.entries(real)) {
      const [left, right] = await marked(query);
      if (left > from + 0.5 || right < to - 0.5 || left < from - 8 || right > to + 8) fail({ query, from, to, left, right });
    }
    return "ok";
  });

  await run("page numbers: inside the page when the crop box is larger", async () => {
    await open("add-page-numbers");
    await page.setInputFiles("#fileInput", path.join(FIX, "large-cropbox.pdf"));
    await waitIdle();
    await page.selectOption("#numberPosition", "bottom-right");
    await page.click("#processBtn");
    await download();
    const y = await page.evaluate(async () => {
      const pdf = await PDFLib.PDFDocument.load(TrustPDF.download.bytes);
      const streams = pdf.getPage(0).node.lookup(PDFLib.PDFName.of("Contents"));
      const all = streams.asArray().map((_, i) => { const s = streams.lookup(i); return new TextDecoder("latin1").decode(s.getContents && !(s instanceof PDFLib.PDFRawStream) ? s.getUnencodedContents() : PDFLib.decodePDFRawStream(s).decode()); }).join("\n");
      const m = [...all.matchAll(/([-\d.]+) ([-\d.]+) Tm/g)].pop();
      return [Number(m[1]), Number(m[2])];
    });
    if (!(y[0] > 0 && y[0] < 595 && y[1] > 0 && y[1] < 842)) fail(y);
    return y.join(", ");
  });

  await run("a cut-off file is refused, not saved with blank pages", async () => {
    for (const tool of ["add-page-numbers", "merge-pdf", "compress-pdf", "sign-pdf", "rotate-pdf-pages"]) {
      await open(tool);
      await page.setInputFiles("#fileInput", path.join(FIX, "cut-off.pdf"));
      await waitIdle();
      await page.click("#processBtn");
      await page.locator("#toolMessage .alert-danger").waitFor({ timeout: 10000 });
      await waitIdle();
      if (!/incomplete|could not be read/.test(await message())) fail(`${tool}: ${await message()}`);
      if (await page.locator("#downloadArea").isVisible()) fail(`${tool} saved a file`);
    }
    return "ok";
  });
  problems.splice(0, problems.length, ...problems.filter((p) => !/INCOMPLETE_PDF|InvalidPDFException/.test(p)));

  await run("restricted PDF: recognised by Unlock, said at once by Sign, readable in the viewer", async () => {
    await open("protect-pdf");
    const restricted = await page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const out = await TrustPDF.runQpdf(bytes, ["--encrypt", "--user-password=", "--owner-password=x", "--bits=256", "--modify=none", "--", "/in.pdf", "/out.pdf"]);
      return btoa(Array.from(out, (b) => String.fromCharCode(b)).join(""));
    }, read("three.pdf"));
    const file = { name: "restricted.pdf", mimeType: "application/pdf", buffer: Buffer.from(restricted, "base64") };
    await open("unlock-pdf");
    await page.setInputFiles("#fileInput", file);
    await page.locator("#fileInfo", { hasText: "has restrictions" }).waitFor({ timeout: 10000 });
    await page.click("#processBtn");
    await download();
    await open("sign-pdf");
    await page.setInputFiles("#fileInput", file);
    await page.locator("#toolMessage", { hasText: "protected against changes" }).waitFor({ timeout: 10000 });
    await open("pdf-metadata-viewer");
    await page.setInputFiles("#fileInput", file);
    await page.click("#processBtn");
    await page.locator("#metadataResult", { hasText: "Fixture Author" }).waitFor({ timeout: 10000 });
    return "ok";
  });

  await run("crop: a click keeps the area, pages of another size scale it", async () => {
    await open("crop-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "two-sizes.pdf"));
    await page.locator("#cropBox").waitFor({ state: "visible" });
    await waitIdle();
    for (const id of ["marginTop", "marginRight", "marginBottom", "marginLeft"]) await page.fill(`#${id}`, "40");
    await page.locator("#previewCanvas").scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    const canvas = await page.locator("#previewCanvas").boundingBox();
    await page.mouse.click(canvas.x + 15, canvas.y + canvas.height / 2);
    await page.click("#nextPageBtn");
    await waitIdle();
    const second = await page.inputValue("#marginLeft");
    await page.click("#prevPageBtn");
    await waitIdle();
    const first = await page.inputValue("#marginLeft");
    if (first !== "40" || second !== "80") fail({ first, second });
    return `${first} mm, ${second} mm on the page twice the size`;
  });

  await run("images to pdf: a HEIC photo this browser cannot open is named", async () => {
    await open("images-to-pdf");
    await page.setInputFiles("#fileInput", path.join(FIX, "photo.heic"));
    await page.click("#processBtn");
    await page.locator("#toolMessage", { hasText: "photo.heic is a HEIC photo" }).waitFor({ timeout: 10000 });
    return "ok";
  });

  await run("page ranges: spaces and long dashes; reorder with the arrow keys", async () => {
    await open("reorder-pdf-pages");
    const pages = await page.evaluate(() => ["1 - 3", "1\u20133", "2, 4\u20145"].map((t) => TrustPDF.parsePageRanges(t, 5).join("")).join(" "));
    if (pages !== "123 123 245") fail(pages);
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await page.locator("#pageGrid li").first().waitFor();
    await waitIdle();
    await page.focus("#pageGrid li");
    await page.keyboard.press("ArrowRight");
    const order = await page.locator("#pageGrid li").evaluateAll((all) => all.map((li) => li.dataset.pageNumber).join(""));
    if (order !== "213") fail(order);
    return `${pages}; ${order}`;
  });

  await run("fill form: a PDF without fields says so", async () => {
    await open("fill-pdf-form");
    await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
    await page.locator("#toolMessage .alert-warning").waitFor();
    await page.click("#processBtn");
    await page.locator("#toolMessage .alert-danger").waitFor();
    if (!(await page.locator("#processBtn").isEnabled())) throw new Error("process button not re-enabled");
  });

  await run("crawler files", async () => {
    for (const p of ["/robots.txt", "/sitemap.xml", "/llms.txt", "/llms-full.txt", "/manifest.webmanifest", "/.well-known/security.txt"]) {
      const r = await page.goto(BASE + p);
      if (r.status() !== 200) throw new Error(`${p} -> ${r.status()}`);
    }
  });

  await run("static pages", async () => {
    for (const p of ["/", "/about/", "/privacy/", "/cookies/", "/terms/", "/privacy-tools/", "/guides/", "/guides/redact-pdf-without-uploading/"]) {
      const r = await page.goto(BASE + p);
      if (r.status() !== 200) throw new Error(`${p} -> ${r.status()}`);
    }
    
    await page.goto(BASE + "/");
    await page.screenshot({ path: path.join(OUT, "home-light.png"), fullPage: true });
  });

  await run("home: search filters the tools, Enter opens the first match", async () => {
    await page.goto(BASE + "/");
    await page.fill("#toolSearch", "password");
    const shown = await page.locator("[data-tool-search]:not(.d-none) h3").allInnerTexts();
    if (!shown.includes("Protect PDF") || !shown.includes("Unlock PDF") || shown.includes("Merge PDF")) throw new Error(shown.join(", "));
    await page.fill("#toolSearch", "zzzz");
    if (!(await page.locator("#toolSearchEmpty").isVisible())) throw new Error("no 'no match' message");
    await page.fill("#toolSearch", "merg");
    await Promise.all([page.waitForURL("**/tools/merge-pdf/"), page.press("#toolSearch", "Enter")]);
    return shown.join(", ");
  });

  await run("offline: the service worker registers and controls the site", async () => {
    await page.goto(BASE + "/");
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    if (!scope.endsWith("/")) throw new Error("scope " + scope);
    return scope;
  });

  // The proof that nothing is uploaded: with the network switched off the tools still work.
  await run("offline: tools work with no connection, unknown pages get the offline page", async () => {
    await page.goto(BASE + "/offline/");
    await page.locator('#offlineStatus[data-state="ready"]').waitFor({ timeout: 90000 });
    // Password library and Unicode font: already stored if an earlier test used them.
    if (await page.locator("#extrasBtn").isVisible()) await page.click("#extrasBtn");
    await page.locator("#extrasSaved:not(.d-none)").waitFor({ timeout: 60000 });
    await page.context().setOffline(true);
    try {
      await page.goto(BASE + "/tools/merge-pdf/");
      if (!(await page.locator("#offlineBadge").isVisible())) throw new Error("no offline badge");
      await page.setInputFiles("#fileInput", [path.join(FIX, "three.pdf"), path.join(FIX, "five pages.pdf")]);
      await page.click("#processBtn");
      await page.locator("#downloadArea").waitFor({ state: "visible", timeout: 30000 });
      const merged = (await inspect()).pages;
      if (merged !== 8) throw new Error("merged pages " + merged);
      await page.goto(BASE + "/tools/protect-pdf/");
      await page.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
      const passwords = page.locator("input[type=password]");
      for (let i = 0; i < await passwords.count(); i++) await passwords.nth(i).fill("secret123");
      await page.click("#processBtn");
      await page.locator("#downloadArea").waitFor({ state: "visible", timeout: 30000 });
      await page.goto(BASE + "/tools/no-such-tool/");
      if (!(await page.locator("#notSavedNotice").isVisible())) throw new Error("no offline page for an unsaved page");
      return "merge + protect offline, fallback page ok";
    } finally {
      await page.context().setOffline(false);
    }
  });

  // Browsers a year or two old (Safari before 27 and every iOS browser, Chrome on Android
  // before 140) lack some of the newest JavaScript built-ins. PDF.js must still work there.
  await run("older browsers: PDF to Text and OCR without the newest built-ins", async () => {
    const STRIP = "delete Math.sumPrecise; delete Uint8Array.prototype.toHex; delete Uint8Array.prototype.toBase64; " +
      "delete Uint8Array.fromBase64; if (self.ReadableStream) delete ReadableStream.prototype[Symbol.asyncIterator];\n";
    const old = await browser.newContext({ acceptDownloads: true });
    await old.addInitScript(STRIP);
    await old.route(/pdf\.worker\.min\.js/, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: STRIP + (await response.text()) });  // the worker too
    });
    const p = await old.newPage();
    try {
      await p.goto(`${BASE}/tools/pdf-to-text/`);
      if (await p.evaluate(() => typeof Uint8Array.prototype.toHex !== "undefined")) throw new Error("built-ins not removed");
      await p.setInputFiles("#fileInput", path.join(FIX, "three.pdf"));
      await p.click("#processBtn");
      await p.locator("#downloadArea").waitFor({ state: "visible", timeout: 30000 });
      await p.goto(`${BASE}/tools/ocr-pdf/`);
      await p.setInputFiles("#fileInput", path.join(FIX, "scan.pdf"));
      await p.locator("#fileInfo", { hasText: "page" }).waitFor({ timeout: 30000 });
      await p.click("#processBtn");
      await p.locator("#downloadArea").waitFor({ state: "visible", timeout: 120000 });
      return "text + OCR ok";
    } finally {
      await old.close();
    }
  });

  const real = problems.filter((p) => !/favicon|net::ERR/.test(p));
  console.log(`\nConsole problems: ${real.length}`);
  real.slice(0, 10).forEach((p) => console.log("  " + p));
  if (real.length) process.exitCode = 1;

  await browser.close();
})();
