(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  // Page count of each chosen file, so adding one more PDF does not reopen the others.
  const pageCounts = new WeakMap();

  // The ZIP is built in memory. Past this the browser is likely to run out, so stop with
  // a clear message while the work so far has cost little, rather than crash at the end.
  const MAX_OUTPUT_BYTES = 1.5 * 1024 * 1024 * 1024;

  function syncQuality() {
    const png = $("imgFormat").value === "png";
    $("qualityGroup").classList.toggle("d-none", png);
  }
  $("imgFormat").addEventListener("change", syncQuality);
  syncQuality();

  /** Picking pages only makes sense for one PDF; several PDFs are converted whole. */
  function syncPages(fileCount) {
    $("pagesGroup").classList.toggle("d-none", fileCount > 1);
  }

  /** Errors of one file among several should say which file. */
  function named(error, file, several) {
    if (!several || !error || !error.friendly) return error;
    const wrapped = new T.ToolError(`${file.name}: ${error.message}`, { category: error.category, link: error.link });
    return wrapped;
  }

  const handler = T.initTool({
    files: {
      multiple: true,
      accept: "pdf",
      fileListId: "fileList",
      totalSizeId: "totalSize",
      async onChange(files) {
        syncPages(files.length);
        handler.setInfo("");
        if (!files.length) return;
        T.busy(files.length === 1 ? "Reading PDF…" : "Reading PDFs…");
        try {
          let total = 0;
          for (const file of files) {
            if (!pageCounts.has(file)) {
              try {
                const pdf = await T.openWithPdfjs(file);
                pageCounts.set(file, pdf.numPages);
                await pdf.release();
              } catch (error) {
                throw named(error, file, files.length > 1);
              }
            }
            total += pageCounts.get(file);
          }
          const pages = `${total} page${total === 1 ? "" : "s"}`;
          handler.setInfo(files.length === 1 ? pages : `${files.length} PDFs, ${pages} in total. Every page of every PDF will be converted.`);
        } finally {
          T.idle();
        }
      },
    },
    busyText: "Converting…",
    reset() {
      $("imgFormat").value = $("imgFormat").dataset.default || "jpg";
      $("imgDpi").value = "150";
      $("imgQuality").value = "0.9";
      $("pages").value = "";
      syncQuality();
      syncPages(0);
    },

    async process() {
      const files = handler.getFiles();
      if (!files.length) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });
      const several = files.length > 1;

      const png = $("imgFormat").value === "png";
      const ext = png ? "png" : "jpg";
      const type = png ? "image/png" : "image/jpeg";
      const dpi = Number($("imgDpi").value) || 150;
      const quality = Number($("imgQuality").value) || 0.9;

      const images = [];
      const folders = new Set();
      let bytesSoFar = 0;
      let locked = false;

      for (let f = 0; f < files.length; f++) {
        const file = files[f];
        let pdf;
        try {
          pdf = await T.openWithPdfjs(file);
        } catch (error) {
          throw named(error, file, several);
        }
        try {
          const total = pdf.numPages;
          const input = several ? "" : $("pages").value.trim();
          const targets = input ? T.parsePageRanges(input, total) : Array.from({ length: total }, (_, i) => i + 1);
          if (!targets.length) throw new T.ToolError("Please choose the pages to convert, or leave the field empty for all pages.", { category: "pages" });

          if (!locked) {
            handler.lock();
            locked = true;
          }

          // Several PDFs: one folder per PDF inside the ZIP, named after the file. Two
          // files with the same name get "name (2)".
          let folder = "";
          if (several) {
            const base = T.makeFilename(file.name, "", "x").slice(0, -2);
            folder = base;
            for (let n = 2; folders.has(folder.toLowerCase()); n++) folder = `${base} (${n})`;
            folders.add(folder.toLowerCase());
          }

          for (let i = 0; i < targets.length; i++) {
            const n = targets[i];
            T.busy(several
              ? `PDF ${f + 1} of ${files.length}: rendering page ${i + 1} of ${targets.length}…`
              : `Rendering page ${n} (${i + 1} of ${targets.length})…`);
            await T.nextFrame();
            try {
              const { canvas } = await T.renderPage(pdf, n, dpi);
              const name = T.makeFilename(file.name, `page-${n}`, ext);
              const bytes = await T.canvasToBytes(canvas, type, quality);
              canvas.width = canvas.height = 0; // free the memory right away
              images.push({ name: folder ? `${folder}/${name}` : name, bytes, page: n });
              bytesSoFar += bytes.length;
              if (bytesSoFar > MAX_OUTPUT_BYTES) {
                throw new T.ToolError("These images add up to more than a browser can hold in memory at once. Choose a lower resolution, JPG instead of PNG, or convert fewer PDFs at a time.", { category: "memory" });
              }
            } finally {
              T.idle();
            }
          }
        } finally {
          pdf.release();
        }
      }

      if (images.length === 1) {
        T.finish(images[0].bytes, images[0].name, { type, note: `Converted page ${images[0].page} to ${ext.toUpperCase()} at ${dpi} DPI.` });
        return;
      }
      const zip = new T.Zip();
      images.forEach((img) => zip.add(img.name, img.bytes));
      const suffix = ext === "png" ? "png-images" : "jpg-images";
      T.finish(zip.build(), several ? `${files.length}-pdfs-${suffix}.zip` : T.makeFilename(files[0].name, suffix, "zip"), {
        type: "application/zip",
        note: several
          ? `Converted ${images.length} pages from ${files.length} PDFs to ${ext.toUpperCase()} images at ${dpi} DPI, packed in one ZIP file with a folder for each PDF.`
          : `Converted ${images.length} pages to ${ext.toUpperCase()} images at ${dpi} DPI, packed in a ZIP file.`,
      });
    },
  });
})();
