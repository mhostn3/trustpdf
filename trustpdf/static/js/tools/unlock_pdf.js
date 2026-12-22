(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  const FORGOTTEN = "Unlock PDF removes a password you know; it cannot find or break a forgotten one.";

  let plain = false; // true when the file has neither a password nor restrictions
  let needsPassword = null; // null = unknown, true/false after reading the file

  $("showPassword").addEventListener("change", () => {
    $("pdfPassword").type = $("showPassword").checked ? "text" : "password";
  });

  async function inspect(file) {
    const pdfjsLib = await T.loadPdfjs();
    const data = new Uint8Array(await file.arrayBuffer());
    const task = pdfjsLib.getDocument({ data, isEvalSupported: false, password: "" });
    try {
      const pdf = await task.promise;
      return { needsPassword: false, restricted: await T.isRestricted(pdf), pages: pdf.numPages };
    } catch (error) {
      if (error && error.name === "PasswordException") return { needsPassword: true };
      if (error && error.name === "InvalidPDFException") throw new T.ToolError("This file could not be read as a PDF.", { category: "unreadable" });
      throw error;
    } finally {
      task.destroy();
    }
  }

  const handler = T.initTool({
    files: {
      multiple: false,
      accept: "pdf",
      async onChange(files) {
        needsPassword = null;
        plain = false;
        if (!files.length) return;
        T.busy("Checking the PDF…");
        try {
          const info = await inspect(files[0]);
          if (handler.getSingleFile() !== files[0]) return; // another file was chosen meanwhile
          needsPassword = info.needsPassword;
          plain = !info.needsPassword && !info.restricted;
          if (info.needsPassword) {
            handler.setInfo("This PDF needs a password to open. Type it below.");
            $("pdfPassword").focus();
          } else if (info.restricted) {
            handler.setInfo(`${info.pages} page${info.pages === 1 ? "" : "s"} · opens without a password, but has restrictions (printing, copying or editing). Unlock removes them.`);
          } else {
            handler.setInfo(`${info.pages} page${info.pages === 1 ? "" : "s"} · this PDF is not password-protected or restricted.`);
          }
        } finally {
          T.idle();
        }
      },
    },
    busyText: "Removing the password…",
    reset() {
      $("pdfPassword").value = "";
      needsPassword = null;
    },

    async process() {
      const file = handler.getSingleFile();
      if (!file) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });
      const password = $("pdfPassword").value;
      if (needsPassword && !password) {
        $("pdfPassword").focus();
        throw new T.ToolError(`This PDF needs its password to open. Type it in the “Current password” field above. ${FORGOTTEN}`, { category: "no-password" });
      }

      if (needsPassword) {
        // Check the password with PDF.js first: a clear message beats qpdf's.
        const pdfjsLib = await T.loadPdfjs();
        const task = pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false, password });
        try {
          await task.promise;
        } catch (error) {
          if (error && error.name === "PasswordException") {
            $("pdfPassword").focus();
            throw new T.ToolError(`Wrong password. Please check it (capital letters count) and try again. ${FORGOTTEN}`, { category: "wrong-password" });
          }
          throw error;
        } finally {
          task.destroy();
        }
      }

      handler.lock();
      const args = [];
      if (password) args.push(`--password=${password}`);
      args.push("--decrypt", "/in.pdf", "/out.pdf");
      const bytes = await T.runQpdf(new Uint8Array(await file.arrayBuffer()), args);
      T.finish(bytes, T.makeFilename(file.name, "unlocked"), {
        note: plain
          ? "This PDF had no password and no restrictions, so there was nothing to remove. The saved copy is the same document."
          : "Password and restrictions removed. The PDF now opens without a password.",
      });
    },
  });
})();
