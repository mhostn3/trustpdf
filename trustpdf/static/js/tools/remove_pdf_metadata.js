(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  /** The report of T.metadata.clean() as [label, value] rows a visitor can read. */
  function rows(report) {
    const order = ["Title", "Author", "Subject", "Keywords", "Created with", "PDF software", "Created", "Last changed"];
    const rank = (label) => (order.includes(label) ? order.indexOf(label) : order.length);
    const out = report.info.map(([label, value]) => [label, value || "(empty)"]).sort((a, b) => rank(a[0]) - rank(b[0]));
    if (report.xmp) {
      out.push(["Hidden XMP metadata", plural(report.xmp, "block", "blocks")
        + (report.xmpDetails.length ? `: ${report.xmpDetails.join(", ")}` : "")]);
    }
    if (report.photos) out.push(["Hidden data inside pictures", `in ${plural(report.photos, "picture", "pictures")} (such as camera, date and GPS position)`]);
    if (report.comments) {
      const names = report.commentAuthors.slice(0, 5).map((name) => `“${name}”`).join(", ");
      out.push(["Names on comments", `${names}${report.commentAuthors.length > 5 ? "…" : ""} on ${plural(report.comments, "comment", "comments")}`]);
    }
    if (report.thumbnails) out.push(["Page thumbnails", plural(report.thumbnails, "old preview picture", "old preview pictures")]);
    if (report.appData) out.push(["Private application data", `${plural(report.appData, "block", "blocks")} kept by the program that made the file`]);
    if (report.leftovers) out.push(["Leftovers of earlier edits", plural(report.leftovers, "unused object", "unused objects")]);
    if (report.fileId) out.push(["File identifier", "the same in every copy and version of this file"]);
    return out;
  }

  /** One sentence saying what was taken out. */
  function summary(report) {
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

  function showFindings(report) {
    const list = $("findingsList");
    list.replaceChildren();
    for (const [label, value] of rows(report)) {
      const dt = document.createElement("dt");
      dt.className = "col-sm-5";
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.className = "col-sm-7 text-break";
      dd.textContent = value;
      list.append(dt, dd);
    }
    $("findingsTitle").textContent = report.total
      ? "Found in this file, and removed with one click:"
      : "Nothing found: this file carries no metadata.";
    $("commentsOption").classList.toggle("d-none", !report.comments);
    $("attachmentsNote").classList.toggle("d-none", !report.attachments);
    $("findings").classList.remove("d-none");
  }

  function hideFindings() {
    $("findings").classList.add("d-none");
    $("findingsList").replaceChildren();
    $("commentsOption").classList.add("d-none");
    $("attachmentsNote").classList.add("d-none");
    $("removeCommentAuthors").checked = true;
  }

  const handler = T.initTool({
    files: {
      multiple: false,
      accept: "pdf",
      async onChange(files) {
        hideFindings();
        if (!files.length) return;
        T.busy("Looking for metadata…");
        try {
          // Clean a throwaway copy: the list then shows exactly what the button will remove.
          showFindings(T.metadata.clean(await T.loadPdf(files[0])));
        } finally {
          T.idle();
        }
      },
    },
    busyText: "Removing metadata…",
    reset: hideFindings,

    async process() {
      const file = handler.getSingleFile();
      if (!file) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });

      const doc = await T.loadPdf(file);
      handler.lock();
      const report = T.metadata.clean(doc, { commentAuthors: $("removeCommentAuthors").checked });
      const bytes = await doc.save();

      // Do not take the result on trust: open the saved file and look again.
      const check = T.metadata.clean(await T.loadPdf(bytes), { commentAuthors: $("removeCommentAuthors").checked });
      if (check.total) {
        throw new T.ToolError("Some metadata could not be removed from this PDF, so no file was saved. Please report this file's kind (which program made it) on GitHub.", { category: "engine" });
      }

      const saved = file.size - bytes.length;
      T.finish(bytes, T.makeFilename(file.name, "clean"), {
        note: (report.total
          ? summary(report)
          : "This file had no metadata. The saved copy is the same document, rebuilt.")
          + " Checked: the saved file has none left."
          + (saved > 1024 ? ` It is also ${T.formatSize(saved)} smaller.` : "")
          + (report.attachments ? " The attached files inside the PDF were kept as they are." : ""),
      });
    },
  });
})();
