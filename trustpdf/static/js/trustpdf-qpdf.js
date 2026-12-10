/*
  qpdf (compiled to WebAssembly) for the password tools. Loaded on demand,
  from this origin, the first time a tool needs it. Exposes TrustPDF.qpdf().

  The <script> tag that includes this file carries data-qpdf-js and
  data-qpdf-wasm with the URLs of the two qpdf files.
*/
(function () {
  "use strict";
  const T = window.TrustPDF;
  const script = document.currentScript;
  const QPDF_JS = script && script.dataset.qpdfJs;
  const QPDF_WASM = script && script.dataset.qpdfWasm;

  let modulePromise = null;
  let stderr = [];
  let capturing = false;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new T.ToolError("The PDF encryption library could not be loaded. Please check your connection and refresh the page.", { category: "network" }));
      document.head.appendChild(el);
    });
  }

  async function qpdf() {
    if (!modulePromise) {
      modulePromise = (async () => {
        T.busy("Loading qpdf, the PDF repair and encryption engine (1.3 MB, once)…");
        try {
          await loadScript(QPDF_JS);
          const factory = window.Module; // defined by qpdf.js
          // This qpdf build ignores printErr and keeps the console.error it finds when it
          // starts, so hand it one that collects qpdf's messages while runQpdf is running
          // (they are shown to the visitor in a cleaner form) and logs anything else.
          const consoleError = console.error;
          console.error = (...parts) => {
            if (capturing) stderr.push(parts.map(String).join(" "));
            else consoleError.apply(console, parts);
          };
          try {
            return await factory({
              noInitialRun: true,
              locateFile: () => QPDF_WASM,
              print: () => {},
              printErr: (line) => stderr.push(String(line)),
            });
          } finally {
            console.error = consoleError;
          }
        } finally {
          T.idle();
        }
      })().catch((error) => {
        modulePromise = null;
        throw error;
      });
    }
    return modulePromise;
  }

  /**
   * Run qpdf on `bytes` with the given arguments; "/in.pdf" and "/out.pdf"
   * are substituted with the virtual file names. Returns the output bytes.
   * Throws ToolError with qpdf's message on failure.
   */
  async function runQpdf(bytes, args) {
    const q = await qpdf();
    stderr = [];
    q.FS.writeFile("/in.pdf", bytes);
    let code;
    capturing = true;  // see qpdf(): qpdf's messages go to stderr, not the console
    try {
      code = q.callMain(args);
    } catch (error) {
      code = typeof error === "number" ? error : 2;
    } finally {
      capturing = false;
    }
    const message = stderr.join("\n").replace(/^[^:\n]*: (\/in\.pdf: )?/gm, "").trim();
    try { q.FS.unlink("/in.pdf"); } catch (_) { /* ignore */ }

    if (code !== 0 && code !== 3) { // 3 = finished with warnings
      try { q.FS.unlink("/out.pdf"); } catch (_) { /* ignore */ }
      if (/invalid password/i.test(message)) throw new T.ToolError("Wrong password. Please check it and try again.", { category: "wrong-password" });
      throw new T.ToolError(message ? `qpdf: ${message}` : "The PDF could not be processed. It may be damaged.", { category: "unreadable" });
    }
    const out = q.FS.readFile("/out.pdf");
    q.FS.unlink("/out.pdf");
    return out;
  }

  T.qpdf = qpdf;
  T.runQpdf = runQpdf;
})();
