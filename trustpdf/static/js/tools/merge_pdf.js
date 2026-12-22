(function () {
  "use strict";
  const T = window.TrustPDF;

  /**
   * Some PDFs open fine in a PDF reader but have a damaged or unusual structure that
   * pdf-lib cannot copy pages from. qpdf rebuilds such a file the way PDF readers do;
   * retry the merge with the rebuilt copy. Returns true when the file was rebuilt.
   */
  async function repair(error, inputs, repaired) {
    const i = error.index;
    if (repaired.has(i) || !T.runQpdf) return false;
    if (/^INCOMPLETE_PDF/.test(error.message)) return false;  // cut off: a rebuilt copy would have blank pages
    if (!["other", "unreadable"].includes(T.errorCategory(error))) return false;  // not for passwords or memory
    repaired.add(i);
    const head = new TextDecoder("latin1").decode(new Uint8Array(inputs[i], 0, Math.min(1024, inputs[i].byteLength)));
    if (!head.includes("%PDF-")) return false;  // not a PDF at all: nothing to repair
    try {
      T.progress(`Repairing ${handler.getFiles()[i].name}…`);
      const bytes = await T.runQpdf(new Uint8Array(inputs[i]), ["/in.pdf", "/out.pdf"]);
      inputs[i] = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return true;
    } catch (_) {
      return false;  // qpdf could not read it either: report the original failure
    }
  }

  const handler = T.initTool({
    files: { multiple: true, sortable: true, accept: "pdf", fileListId: "fileList", totalSizeId: "totalSize" },
    busyText: "Merging…",

    async process() {
      const files = handler.getFiles();

      if (!files.length) {
        throw new T.ToolError("Please add at least one PDF file to merge.", { category: "no-file" });
      }
      if (files.length === 1) {
        T.messages.info("Only one file selected. Add more files to merge them, or save this one as is.");
      }

      handler.lock();
      // The merge itself runs in a worker, so the page stays responsive with big files.
      const inputs = await Promise.all(files.map((file) => file.arrayBuffer().catch((error) => {
        // Usually the file was changed or moved after it was added: say which one. The
        // changed file would be added as a new entry, so the stale one has to go first.
        const text = T.errorCategory(error) === "file-changed"
          ? "the browser can no longer read this file: it was changed, moved or replaced after you added it. Remove it from the list, add it again, then try again."
          : T.friendlyMessage(error);
        const wrapped = new T.ToolError(`${file.name}: ${text}`);
        wrapped.cause = error;
        throw wrapped;
      })));
      const repaired = new Set();
      let result;
      for (;;) {
        // The worker takes the buffers over, so send copies and keep the originals for a retry.
        const buffers = inputs.map((buffer) => buffer.slice(0));
        try {
          result = await T.runInWorker("merge", { buffers }, {
            transfer: buffers,
            onProgress: ({ index, total }) => T.progress(`Merging file ${index + 1} of ${total}: ${files[index].name}`),
          });
          break;
        } catch (error) {
          if (error.index === undefined) throw error;
          const fixed = await repair(error, inputs, repaired);
          if (fixed) continue;
          const wrapped = new T.ToolError(`${files[error.index].name}: ${T.friendlyMessage(error)}`);
          wrapped.cause = error;  // analytics reports the real category (password, unreadable, ...)
          throw wrapped;
        }
      }

      T.finish(result.bytes, T.makeFilename(files[0].name, "merged"), {
        note: `Merged ${files.length} file${files.length === 1 ? "" : "s"} into ${result.pages} page${result.pages === 1 ? "" : "s"}.`,
      });
    },
  });
})();
