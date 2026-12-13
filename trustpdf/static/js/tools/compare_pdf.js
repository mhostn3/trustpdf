(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  /* ----------------------------------------------------------------- */
  /*  Diff                                                              */
  /* ----------------------------------------------------------------- */

  // Largest number of edits the fallback search follows before it gives up and
  // reports the whole stretch as replaced (keeps time and memory bounded).
  const MAX_EDITS = 1500;

  /**
   * Myers' shortest-edit-script between a[aLo..aHi) and b[bLo..bHi).
   * Appends { t: "=" | "-" | "+", a, b } to `out` (a / b are indexes, -1 when absent).
   */
  function myers(a, aLo, aHi, b, bLo, bHi, out) {
    const n = aHi - aLo;
    const m = bHi - bLo;
    const max = Math.min(n + m, MAX_EDITS);
    const off = max + 1;
    const v = new Int32Array(2 * max + 3);
    const trace = [];
    let found = -1;

    search: for (let d = 0; d <= max; d++) {
      trace.push(v.slice(off - d - 1, off + d + 2));  // v before round d; diagonal k is at k + d + 1
      for (let k = -d; k <= d; k += 2) {
        let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && a[aLo + x] === b[bLo + y]) { x++; y++; }
        v[off + k] = x;
        if (x >= n && y >= m) { found = d; break search; }
      }
    }

    if (found < 0) {
      for (let i = aLo; i < aHi; i++) out.push({ t: "-", a: i, b: -1 });
      for (let j = bLo; j < bHi; j++) out.push({ t: "+", a: -1, b: j });
      return;
    }

    const steps = [];
    let x = n;
    let y = m;
    for (let d = found; d > 0; d--) {
      const snap = trace[d];
      const at = (k) => snap[k + d + 1];
      const k = x - y;
      const prevK = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
      const prevX = at(prevK);
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) { steps.push("="); x--; y--; }
      if (x === prevX) { steps.push("+"); y--; } else { steps.push("-"); x--; }
    }
    while (x > 0 && y > 0) { steps.push("="); x--; y--; }

    let i = aLo;
    let j = bLo;
    for (let s = steps.length - 1; s >= 0; s--) {
      const t = steps[s];
      if (t === "=") out.push({ t, a: i++, b: j++ });
      else if (t === "-") out.push({ t, a: i++, b: -1 });
      else out.push({ t, a: -1, b: j++ });
    }
  }

  /** Lines that occur exactly once on each side, as the longest run that keeps its order. */
  function anchors(a, aLo, aHi, b, bLo, bHi) {
    const seen = new Map();
    for (let i = aLo; i < aHi; i++) {
      const e = seen.get(a[i]);
      if (e) e.ca++; else seen.set(a[i], { ca: 1, cb: 0, ia: i, ib: -1 });
    }
    for (let j = bLo; j < bHi; j++) {
      const e = seen.get(b[j]);
      if (e) { e.cb++; e.ib = j; }
    }
    const pairs = [];
    for (const e of seen.values()) if (e.ca === 1 && e.cb === 1) pairs.push(e);  // Map keeps the order of a
    if (!pairs.length) return pairs;

    // Longest increasing subsequence on the position in b (patience sorting).
    const tops = [];
    const prev = new Array(pairs.length).fill(-1);
    for (let p = 0; p < pairs.length; p++) {
      let lo = 0;
      let hi = tops.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pairs[tops[mid]].ib < pairs[p].ib) lo = mid + 1; else hi = mid;
      }
      if (lo > 0) prev[p] = tops[lo - 1];
      tops[lo] = p;
    }
    const chain = [];
    for (let p = tops[tops.length - 1]; p >= 0; p = prev[p]) chain.push(pairs[p]);
    return chain.reverse();
  }

  /**
   * Patience diff: lines unique to both sides anchor the comparison, so a moved or
   * repeated line (a blank table row, "Page 2 of 9") cannot pull unrelated text
   * together; what lies between anchors goes to Myers.
   */
  function diffRange(a, aLo, aHi, b, bLo, bHi, out) {
    while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) out.push({ t: "=", a: aLo++, b: bLo++ });
    let tail = 0;
    while (aLo < aHi - tail && bLo < bHi - tail && a[aHi - 1 - tail] === b[bHi - 1 - tail]) tail++;
    aHi -= tail;
    bHi -= tail;

    if (aLo === aHi) {
      for (let j = bLo; j < bHi; j++) out.push({ t: "+", a: -1, b: j });
    } else if (bLo === bHi) {
      for (let i = aLo; i < aHi; i++) out.push({ t: "-", a: i, b: -1 });
    } else {
      const chain = anchors(a, aLo, aHi, b, bLo, bHi);
      if (!chain.length) {
        myers(a, aLo, aHi, b, bLo, bHi, out);
      } else {
        let pa = aLo;
        let pb = bLo;
        for (const { ia, ib } of chain) {
          diffRange(a, pa, ia, b, pb, ib, out);
          out.push({ t: "=", a: ia, b: ib });
          pa = ia + 1;
          pb = ib + 1;
        }
        diffRange(a, pa, aHi, b, pb, bHi, out);
      }
    }
    for (let k = 0; k < tail; k++) out.push({ t: "=", a: aHi + k, b: bHi + k });
  }

  /** Edit script between two arrays of strings. */
  function diff(a, b) {
    const out = [];
    diffRange(a, 0, a.length, b, 0, b.length, out);
    return out;
  }

  /* ----------------------------------------------------------------- */
  /*  Lines and words                                                   */
  /* ----------------------------------------------------------------- */

  /** Join PDF.js text items into lines, keeping the reading order PDF.js gives. */
  function pageLines(content) {
    let out = "";
    let lastY = null;
    for (const item of content.items) {
      if (typeof item.str !== "string") continue;
      const y = item.transform ? item.transform[5] : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && !out.endsWith("\n")) out += "\n";
      out += item.str;
      if (item.hasEOL) out += "\n";
      lastY = y;
    }
    return out.split("\n").map((line) => line.replace(/\s+$/, "")).filter((line) => line.trim());
  }

  /** What two pieces of text are compared by, under the chosen options. */
  function keyOf(text, options) {
    let key = text.normalize("NFC");
    if (options.ignoreSpace) key = key.replace(/\s+/g, " ").trim();
    if (options.ignoreCase) key = key.toLowerCase();
    return key;
  }

  const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

  /**
   * Word-level comparison of a changed line. Returns the two lines as segments
   * [{ text, hit }] (hit = differs from the other side), or null when the lines
   * share too little for the marks to help.
   */
  function wordDiff(left, right, options) {
    const ta = left.match(TOKEN) || [];
    const tb = right.match(TOKEN) || [];
    const ka = ta.map((t) => keyOf(/^\s+$/.test(t) && options.ignoreSpace ? " " : t, { ignoreCase: options.ignoreCase }));
    const kb = tb.map((t) => keyOf(/^\s+$/.test(t) && options.ignoreSpace ? " " : t, { ignoreCase: options.ignoreCase }));
    const ops = diff(ka, kb);

    const isWord = (t) => t.trim() !== "";
    const words = Math.max(ta.filter(isWord).length, tb.filter(isWord).length);
    const shared = ops.filter((op) => op.t === "=" && isWord(ta[op.a])).length;
    if (!words || shared / words < 0.3) return null;

    const build = (tokens, side, mark) => {
      const segs = [];
      for (const op of ops) {
        if (op.t !== "=" && op.t !== mark) continue;
        const text = tokens[op[side]];
        const hit = op.t !== "=";
        const last = segs[segs.length - 1];
        if (last && last.hit === hit) last.text += text; else segs.push({ text, hit });
      }
      return segs;
    };
    return { left: build(ta, "a", "-"), right: build(tb, "b", "+") };
  }

  /**
   * Rows of the side-by-side view from two lists of lines ({ text, page }).
   * A row is { type: "same" | "changed" | "removed" | "added", left, right }, where
   * each side is null or { page, segs: [{ text, hit }] }.
   */
  function buildRows(linesA, linesB, options) {
    const ops = diff(linesA.map((l) => keyOf(l.text, options)), linesB.map((l) => keyOf(l.text, options)));
    const rows = [];
    const plain = (line) => ({ page: line.page, segs: [{ text: line.text, hit: false }] });

    let i = 0;
    while (i < ops.length) {
      if (ops[i].t === "=") {
        rows.push({ type: "same", left: plain(linesA[ops[i].a]), right: plain(linesB[ops[i].b]) });
        i++;
        continue;
      }
      const removed = [];
      const added = [];
      while (i < ops.length && ops[i].t !== "=") {
        if (ops[i].t === "-") removed.push(linesA[ops[i].a]); else added.push(linesB[ops[i].b]);
        i++;
      }
      // Line k taken out sits next to line k put in; where the two are versions of the
      // same sentence the changed words are marked, otherwise they are separate rows.
      const paired = Math.min(removed.length, added.length);
      for (let k = 0; k < paired; k++) {
        const words = wordDiff(removed[k].text, added[k].text, options);
        if (words) {
          rows.push({
            type: "changed",
            left: { page: removed[k].page, segs: words.left },
            right: { page: added[k].page, segs: words.right },
          });
        } else {
          rows.push({ type: "removed", left: plain(removed[k]), right: null });
          rows.push({ type: "added", left: null, right: plain(added[k]) });
        }
      }
      for (let k = paired; k < removed.length; k++) rows.push({ type: "removed", left: plain(removed[k]), right: null });
      for (let k = paired; k < added.length; k++) rows.push({ type: "added", left: null, right: plain(added[k]) });
    }
    return rows;
  }

  const CONTEXT = 2;  // unchanged lines kept around each difference

  /** Rows to show: all of them, or the differences with a little context and "N unchanged" gaps. */
  function visibleRows(rows, showAll) {
    if (showAll) return rows;
    const keep = new Uint8Array(rows.length);
    rows.forEach((row, i) => {
      if (row.type === "same") return;
      for (let k = Math.max(0, i - CONTEXT); k <= Math.min(rows.length - 1, i + CONTEXT); k++) keep[k] = 1;
    });
    const out = [];
    let skipped = 0;
    rows.forEach((row, i) => {
      if (keep[i]) {
        if (skipped) out.push({ type: "gap", count: skipped });
        skipped = 0;
        out.push(row);
      } else {
        skipped++;
      }
    });
    if (skipped) out.push({ type: "gap", count: skipped });
    return out;
  }

  function countRows(rows) {
    const counts = { same: 0, changed: 0, removed: 0, added: 0 };
    for (const row of rows) counts[row.type]++;
    return counts;
  }

  const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

  function summaryText(counts) {
    if (!counts.changed && !counts.removed && !counts.added) return "No differences: the text of the two PDFs is the same.";
    const parts = [];
    if (counts.changed) parts.push(`${plural(counts.changed, "line")} changed`);
    if (counts.removed) parts.push(`${plural(counts.removed, "line")} removed`);
    if (counts.added) parts.push(`${plural(counts.added, "line")} added`);
    return `${parts.join(", ")}. ${plural(counts.same, "line")} unchanged.`;
  }

  const gapText = (count) => `${plural(count, "unchanged line")} hidden`;

  /* ----------------------------------------------------------------- */
  /*  Showing the result                                                */
  /* ----------------------------------------------------------------- */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function sideCells(side, kind) {
    const page = el("td", "cmp-page", side ? String(side.page) : "");
    const text = el("td", `cmp-text${side ? "" : " cmp-empty"}`);
    if (side) {
      for (const seg of side.segs) {
        if (seg.hit) text.appendChild(el(kind === "left" ? "del" : "ins", null, seg.text));
        else text.appendChild(document.createTextNode(seg.text));
      }
    }
    return [page, text];
  }

  function renderTable(rows, names) {
    const table = el("table", "cmp-table");
    const head = el("tr");
    for (const name of names) {
      const th = el("th", "cmp-page", "Pg.");
      th.scope = "col";
      th.setAttribute("aria-label", "Page");
      th.title = "Page";
      const title = el("th", "cmp-text", name);
      title.scope = "col";
      head.append(th, title);
    }
    table.createTHead().appendChild(head);

    const body = table.createTBody();
    for (const row of rows) {
      const tr = el("tr", `cmp-${row.type}`);
      if (row.type === "gap") {
        const td = el("td", null, gapText(row.count));
        td.colSpan = 4;
        tr.appendChild(td);
      } else {
        tr.append(...sideCells(row.left, "left"), ...sideCells(row.right, "right"));
      }
      body.appendChild(tr);
    }
    return table;
  }

  const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // The saved report is a file of its own, opened from the visitor's disk, so it carries its styles.
  // All text from the PDFs and the file names goes through escapeHtml; the report's own policy
  // (the <meta> below) is a second lock: it can show its styles, and can run or load nothing.
  const REPORT_CSS = `
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#111827;margin:2rem auto;max-width:1100px;padding:0 1rem}
h1{font-size:1.4rem;margin:0 0 .25rem}p{margin:.25rem 0}.muted{color:#6b7280;font-size:.875rem}
table{border-collapse:collapse;width:100%;table-layout:fixed;margin-top:1.25rem;font-size:.875rem}
th,td{border:1px solid #e5e9f2;padding:.3rem .5rem;vertical-align:top;text-align:left;overflow-wrap:anywhere;white-space:pre-wrap}
th{background:#f6f8fc}.p{width:3.2rem;color:#6b7280;text-align:right;white-space:nowrap}
.removed td:nth-child(-n+2),.changed td:nth-child(-n+2){background:#fdecec}
.added td:nth-child(n+3),.changed td:nth-child(n+3){background:#e6f6ec}
.e{background:#f6f8fc!important}.gap td{background:#f6f8fc;color:#6b7280;text-align:center;font-style:italic}
del{background:#f5b5b5;text-decoration:none;border-radius:2px}ins{background:#9fdcb5;text-decoration:none;border-radius:2px}
@media print{body{margin:0;max-width:none}}`;

  function reportHtml(result, rows) {
    const cells = (side, tag) => {
      if (!side) return '<td class="p e"></td><td class="e"></td>';
      const text = side.segs.map((s) => (s.hit ? `<${tag}>${escapeHtml(s.text)}</${tag}>` : escapeHtml(s.text))).join("");
      return `<td class="p">${side.page}</td><td>${text}</td>`;
    };
    const body = rows.map((row) => (row.type === "gap"
      ? `<tr class="gap"><td colspan="4">${escapeHtml(gapText(row.count))}</td></tr>`
      : `<tr class="${row.type}">${cells(row.left, "del")}${cells(row.right, "ins")}</tr>`)).join("\n");
    const [a, b] = result.names.map(escapeHtml);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Comparison: ${a} and ${b}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<h1>PDF text comparison</h1>
<p><strong>Original:</strong> ${a} (${escapeHtml(plural(result.pages[0], "page"))})</p>
<p><strong>Changed:</strong> ${b} (${escapeHtml(plural(result.pages[1], "page"))})</p>
<p>${escapeHtml(summaryText(result.counts))}</p>
<p class="muted">${escapeHtml(result.optionsText)} Made on this device with TrustPDF; the files were not uploaded.</p>
<table>
<thead><tr><th class="p">Page</th><th>${a}</th><th class="p">Page</th><th>${b}</th></tr></thead>
<tbody>
${body}
</tbody>
</table>
</body>
</html>
`;
  }

  let result = null;  // { rows, counts, names, pages, optionsText, filename }

  /** Draw the table for the current "show unchanged lines" choice and put the same view in the saved report. */
  function show() {
    if (!result) return;
    const rows = visibleRows(result.rows, $("showAll").checked);
    $("compareTable").replaceChildren(renderTable(rows, result.names));
    const blob = new Blob([reportHtml(result, rows)], { type: "text/html;charset=utf-8" });
    T.download.prepare(blob, result.filename, "text/html");
    return blob;
  }

  /* ----------------------------------------------------------------- */
  /*  Tool                                                              */
  /* ----------------------------------------------------------------- */

  async function readLines(file, label) {
    let pdf;
    try {
      pdf = await T.openWithPdfjs(file);
    } catch (error) {
      // Say which of the two files the problem is in.
      if (error && error.friendly) {
        throw new T.ToolError(`${label} (${file.name}): ${error.message}`, { category: error.category, link: error.link });
      }
      throw error;
    }
    try {
      const lines = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        if ((n - 1) % 10 === 0) {
          T.progress(`Reading ${label.toLowerCase()}, page ${n} of ${pdf.numPages}…`);
          await T.nextFrame();
        }
        const page = await pdf.getPage(n);
        for (const text of pageLines(await page.getTextContent())) lines.push({ text, page: n });
        page.cleanup();
      }
      if (!lines.length) {
        throw new T.ToolError(`${label} (${file.name}) has no text to compare. It is probably a scan (pictures of pages); run OCR on it first.`, { category: "no-text", link: T.OCR_LINK });
      }
      return { lines, pages: pdf.numPages };
    } finally {
      pdf.release();
    }
  }

  // The second drop zone. The shared code (TrustPDF.initTool) owns the first one.
  const second = new T.FileHandler({ dropZoneId: "dropZoneB", inputId: "fileInputB", accept: "pdf" });
  T.lockables.push(second);

  // Pressing the button with only the first file chosen opens the picker for the second
  // one, the way the shared code does for the first. Registered before initTool so it runs first.
  $("processBtn").addEventListener("click", (event) => {
    const first = T.fileHandler;
    if (!first || first.locked || !first.getSingleFile() || second.getSingleFile()) return;
    event.stopImmediatePropagation();
    T.messages.info("Choose the changed PDF too: drop it on the second box, or click that box to select it from your device.");
    if (second.input) second.input.click();
  });

  $("showAll").addEventListener("change", show);

  const handler = T.initTool({
    files: { multiple: false, accept: "pdf" },
    busyText: "Comparing…",
    reset() {
      second.reset();
      result = null;
      $("ignoreSpace").checked = true;
      $("ignoreCase").checked = false;
      $("showAll").checked = false;
      $("compareTable").replaceChildren();
      $("compareSummary").textContent = "";
      $("compareResult").classList.add("d-none");
    },

    async process() {
      const fileA = handler.getSingleFile();
      const fileB = second.getSingleFile();
      if (!fileA || !fileB) throw new T.ToolError("Please select both PDF files first.", { category: "no-file" });

      const options = { ignoreSpace: $("ignoreSpace").checked, ignoreCase: $("ignoreCase").checked };
      handler.lock();
      second.lock();

      const a = await readLines(fileA, "The original");
      const b = await readLines(fileB, "The changed file");

      T.progress("Comparing the text…");
      await T.nextFrame();
      const rows = buildRows(a.lines, b.lines, options);
      const counts = countRows(rows);
      const ignored = [options.ignoreSpace && "spacing", options.ignoreCase && "upper and lower case"].filter(Boolean);
      result = {
        rows,
        counts,
        names: [fileA.name, fileB.name],
        pages: [a.pages, b.pages],
        optionsText: ignored.length ? `Differences in ${ignored.join(" and ")} were ignored.` : "Every difference in the text counts, including spacing.",
        filename: T.makeFilename(fileB.name, "comparison", "html"),
      };

      const summary = summaryText(counts);
      $("compareSummary").textContent = summary;
      $("compareResult").classList.remove("d-none");
      T.finish(show(), result.filename, { type: "text/html", note: summary });
    },
  });

  // For the browser test.
  T.compare = { diff, buildRows, visibleRows };
})();
