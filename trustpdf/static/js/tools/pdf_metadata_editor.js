(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  const FIELDS = ["pdfTitle", "pdfAuthor", "pdfSubject", "pdfKeywords", "pdfCreator", "pdfProducer"];

  function clearFields() {
    FIELDS.forEach((id) => { $(id).value = ""; });
  }

  // Most visitors come to remove everything, so that is the default; "#edit" in a link
  // (guides about changing the title or author) opens the fields instead.
  const mode = () => ($("modeEdit").checked ? "edit" : "remove");
  function showMode() {
    const edit = mode() === "edit";
    $("editFields").classList.toggle("d-none", !edit);
    $("removeNote").classList.toggle("d-none", edit);
    $("processBtn").textContent = edit ? "Update Metadata" : "Remove Metadata";
  }
  if (window.location.hash === "#edit") $("modeEdit").checked = true;
  $("modeRemove").addEventListener("change", showMode);
  $("modeEdit").addEventListener("change", showMode);
  showMode();

  $("clearAllBtn").addEventListener("click", () => {
    clearFields();
    $("stripXmp").checked = true;
    $("keepDates").checked = false;
    T.messages.info("All fields cleared. Click “Update Metadata” to save a PDF with no metadata.");
  });

  async function fillExistingMetadata(file) {
    const doc = await T.loadPdf(file);
    $("pdfTitle").value = doc.getTitle() || "";
    $("pdfAuthor").value = doc.getAuthor() || "";
    $("pdfSubject").value = doc.getSubject() || "";
    $("pdfKeywords").value = doc.getKeywords() || "";
    $("pdfCreator").value = doc.getCreator() || "";
    $("pdfProducer").value = doc.getProducer() || "";

    const pages = doc.getPageCount();
    const xmp = doc.catalog.has(PDFLib.PDFName.of("Metadata"));
    const others = otherInfoKeys(doc);
    handler.setInfo(`${pages} page${pages === 1 ? "" : "s"} · XMP metadata stream: ${xmp ? "present" : "none"}` +
      (others.length ? ` · ${others.length} other entr${others.length === 1 ? "y" : "ies"} (${others.slice(0, 4).join(", ")}${others.length > 4 ? "…" : ""}), removed with “Clear all fields”` : ""));
  }

  const N = (name) => PDFLib.PDFName.of(name);
  const { otherInfoKeys, removeXmp } = T.metadata;

  function keywordList(value) {
    return value.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  }

  const handler = T.initTool({
    files: {
      multiple: false,
      accept: "pdf",
      async onChange(files) {
        if (!files.length) return;
        T.busy("Reading metadata…");
        try {
          await fillExistingMetadata(files[0]);
        } finally {
          T.idle();
        }
      },
    },
    busyText: "Updating…",
    reset() {
      clearFields();
      $("stripXmp").checked = true;
      $("keepDates").checked = false;
    },

    async process() {
      const file = handler.getSingleFile();
      if (!file) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });

      if (mode() === "remove") {
        handler.lock();
        const { bytes, report } = await T.metadata.removeAll(file);
        T.finish(bytes, T.makeFilename(file.name, "no-metadata"), {
          note: (report.total ? T.metadata.summary(report) : "This file had no metadata. The saved copy is the same document, rebuilt.")
            + " Checked: the saved file has none left.",
        });
        return;
      }

      const doc = await T.loadPdf(file);
      handler.lock();

      const title = $("pdfTitle").value.trim();
      const author = $("pdfAuthor").value.trim();
      const subject = $("pdfSubject").value.trim();
      const keywords = keywordList($("pdfKeywords").value);
      const creator = $("pdfCreator").value.trim();
      const producer = $("pdfProducer").value.trim();

      // Setting a field to "" writes an empty string. To truly remove the
      // key we delete it from the Info dictionary instead.
      const info = doc.getInfoDict();
      const setOrDelete = (key, value, setter) => {
        if (value && value.length) setter(value);
        else info.delete(PDFLib.PDFName.of(key));
      };
      setOrDelete("Title", title, (v) => doc.setTitle(v));
      setOrDelete("Author", author, (v) => doc.setAuthor(v));
      setOrDelete("Subject", subject, (v) => doc.setSubject(v));
      setOrDelete("Keywords", keywords, (v) => doc.setKeywords(v));
      setOrDelete("Creator", creator, (v) => doc.setCreator(v));
      setOrDelete("Producer", producer, (v) => doc.setProducer(v));

      const empty = !title && !author && !subject && !keywords.length && !creator && !producer;
      const keepDates = $("keepDates").checked;
      let others = 0;
      if (empty) {
        // "Remove all metadata" means all of it: entries without a field on this page
        // (Company, Manager, document labels...) and, unless they are to be kept, the dates.
        otherInfoKeys(doc).forEach((name) => { info.delete(N(name)); others += 1; });
        if (!keepDates) ["CreationDate", "ModDate"].forEach((name) => info.delete(N(name)));
      } else if (!keepDates) {
        doc.setModificationDate(new Date());
      }

      const strippedXmp = $("stripXmp").checked && removeXmp(doc);

      const bytes = await doc.save();
      const kept = empty ? 0 : otherInfoKeys(doc).length;
      T.finish(bytes, T.makeFilename(file.name, empty ? "no-metadata" : "metadata"), {
        note: (empty ? "Metadata removed." : "Metadata updated.") +
          (others ? ` ${others} other entr${others === 1 ? "y was" : "ies were"} removed as well.` : "") +
          (strippedXmp ? " The XMP metadata was removed too." : "") +
          (kept ? ` ${kept} other entr${kept === 1 ? "y was" : "ies were"} kept; use “Clear all fields” to remove everything.` : ""),
      });
    },
  });
})();
