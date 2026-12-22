(function () {
  "use strict";
  const T = window.TrustPDF;
  const $ = T.$;

  const list = $("formFieldList");
  const box = $("formFields");
  const flatten = $("flattenForm");
  const flattenDefault = flatten.dataset.default === "on";

  // The fields of the loaded file: [{ name, kind, read(), initial }]. Values are read
  // from the inputs when the user clicks the button, then written into a freshly
  // loaded copy of the PDF. Only fields whose value was changed on the page are
  // written: everything else keeps the exact value and look it came with.
  let entries = [];
  let fieldCount = 0;
  let inputs = [];

  function kindOf(field) {
    if (field instanceof PDFLib.PDFTextField) return "text";
    if (field instanceof PDFLib.PDFCheckBox) return "checkbox";
    if (field instanceof PDFLib.PDFRadioGroup) return "radio";
    if (field instanceof PDFLib.PDFDropdown) return "dropdown";
    if (field instanceof PDFLib.PDFOptionList) return "list";
    return null; // push buttons and signature fields have nothing to type
  }

  /**
   * The boxes of a checkbox field that is really a choice: several boxes under one name,
   * each with a value of its own ("Yes" / "No"), of which one can be ticked. Null for an
   * ordinary checkbox. pdf-lib only knows the first box and would clear the others.
   */
  function boxChoices(field) {
    const names = field.acroField.getWidgets().map((w) => w.getOnValue()).filter(Boolean).map((n) => n.decodeText());
    const distinct = [...new Set(names)];
    return distinct.length > 1 ? distinct : null;
  }

  /** The value ticked in such a field, "" when none is. */
  function boxValue(field) {
    const value = field.acroField.dict.lookup(PDFLib.PDFName.of("V"));
    const name = value instanceof PDFLib.PDFName ? value.decodeText() : "";
    return name === "Off" ? "" : name;
  }

  function tickBox(field, name) {
    const N = PDFLib.PDFName;
    const off = N.of("Off");
    field.acroField.dict.set(N.of("V"), name ? N.of(name) : off);
    field.acroField.getWidgets().forEach((w) => {
      const on = w.getOnValue();
      w.setAppearanceState(name && on && on.decodeText() === name ? on : off);
    });
  }

  /**
   * The options of a drop-down or list as [{ value, text }]. A form can store a short value
   * ("SI") for the text people see ("Slovenia"); the file must hold the value.
   */
  function choiceOptions(field) {
    return field.acroField.getOptions().map((o) => {
      const value = o.value.decodeText();
      return { value, text: o.display ? o.display.decodeText() : value };
    });
  }

  /** What is chosen now, as the texts people see (a typed answer that is no option stays as it is). */
  function chosenTexts(field, options) {
    return field.acroField.getValues().map((v) => v.decodeText()).filter(Boolean).map((value) => {
      const option = options.find((o) => o.value === value) || options.find((o) => o.text === value);
      return option ? option.text : value;
    });
  }

  /** "form1[0].page1[0].First_Name[0]" -> "First Name" */
  function prettyName(name) {
    const last = name.split(".").pop().replace(/\[\d+\]$/, "");
    const words = last.replace(/[_]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
  }

  /** The tooltip (/TU) a form designer gave the field, which is usually the question. */
  function fieldLabel(field) {
    try {
      const tu = field.acroField.dict.lookup(PDFLib.PDFName.of("TU"));
      if (tu && typeof tu.decodeText === "function") {
        const text = tu.decodeText().trim();
        if (text) return text.length > 140 ? `${text.slice(0, 137)}…` : text;
      }
    } catch (_) { /* no tooltip */ }
    return prettyName(field.getName());
  }

  /** Page number and position of a field's first widget, for ordering. */
  function placeOf(field, pageOfAnnot) {
    const widget = field.acroField.getWidgets()[0];
    if (!widget) return { page: 0, y: 0, x: 0 };
    const ref = field.doc.context.getObjectRef(widget.dict);
    const page = ref ? pageOfAnnot.get(ref.toString()) || 0 : 0;
    let rect = { x: 0, y: 0 };
    try { rect = widget.getRectangle(); } catch (_) { /* no /Rect */ }
    return { page, y: rect.y, x: rect.x };
  }

  function pageMap(doc) {
    const map = new Map();
    doc.getPages().forEach((page, i) => {
      const annots = page.node.Annots();
      if (!annots) return;
      for (let k = 0; k < annots.size(); k++) {
        const ref = annots.get(k);
        if (ref instanceof PDFLib.PDFRef) map.set(ref.toString(), i + 1);
      }
    });
    return map;
  }

  let uid = 0;
  function makeId() {
    uid += 1;
    return `ff${uid}`;
  }

  function el(tag, attrs = {}, text) {
    const node = document.createElement(tag);
    Object.entries(attrs).forEach(([key, value]) => {
      if (value === true) node.setAttribute(key, "");
      else if (value !== false && value !== null && value !== undefined) node.setAttribute(key, value);
    });
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** Build the input for one field; returns { row, read }. */
  function buildInput(field, kind) {
    const id = makeId();
    const label = fieldLabel(field);
    const readOnly = field.isReadOnly();
    const row = el("div", { class: "mb-3" });

    if (kind === "checkbox" && !boxChoices(field)) {
      const wrap = el("div", { class: "form-check" });
      const input = el("input", { class: "form-check-input", type: "checkbox", id, disabled: readOnly });
      input.checked = field.isChecked();
      wrap.append(input, el("label", { class: "form-check-label", for: id }, label));
      row.append(wrap);
      inputs.push(input);
      return { row, read: () => input.checked };
    }

    row.append(el("label", { class: "form-label", for: id }, label));

    if (kind === "text") {
      const multiline = field.isMultiline();
      const max = field.getMaxLength();
      const input = el(multiline ? "textarea" : "input", {
        class: "form-control",
        id,
        type: multiline ? null : "text",
        rows: multiline ? "3" : null,
        maxlength: max ? String(max) : null,
        autocomplete: "off",
        disabled: readOnly,
      });
      let value = "";
      try { value = field.getText() || ""; } catch (_) { /* rich text */ }
      input.value = value;
      row.append(input);
      inputs.push(input);
      return { row, read: () => input.value };
    }

    const options = kind === "dropdown" || kind === "list" ? choiceOptions(field) : [];

    // A drop-down that also takes an answer of one's own: a text box with suggestions.
    if (kind === "dropdown" && field.isEditable()) {
      const input = el("input", { class: "form-control", id, type: "text", list: `${id}-options`, autocomplete: "off", disabled: readOnly });
      input.value = chosenTexts(field, options)[0] || "";
      const suggestions = el("datalist", { id: `${id}-options` });
      options.forEach((o) => suggestions.append(el("option", { value: o.text })));
      row.append(input, suggestions);
      inputs.push(input);
      return { row, read: () => input.value };
    }

    // Radio groups, drop-downs and lists all become a <select>.
    const multiple = kind === "list" && field.isMultiselect();
    const select = el("select", { class: "form-select", id, multiple, disabled: readOnly });
    const selected = new Set(
      kind === "checkbox" ? [boxValue(field)]
        : kind === "radio" ? [].concat(field.getSelected() || [])
          : chosenTexts(field, options));
    const texts = kind === "checkbox" ? boxChoices(field) : kind === "radio" ? field.getOptions() : options.map((o) => o.text);
    // An answer that is not among the options must not look unanswered.
    selected.forEach((text) => { if (text && !texts.includes(text)) texts.push(text); });
    if (!multiple) select.append(el("option", { value: "" }, "(nothing selected)"));
    texts.forEach((option) => {
      const opt = el("option", { value: option }, option);
      opt.selected = selected.has(option);
      select.append(opt);
    });
    row.append(select);
    inputs.push(select);
    return { row, read: () => (multiple ? Array.from(select.selectedOptions, (o) => o.value) : select.value) };
  }

  function clearFields() {
    entries = [];
    inputs = [];
    fieldCount = 0;
    list.replaceChildren();
    $("formFieldsSummary").textContent = "";
    box.classList.add("d-none");
  }

  async function showFields(file) {
    clearFields();
    const doc = await T.loadPdf(file);
    if (handler.getSingleFile() !== file) return; // another file was chosen meanwhile
    const hadXfa = hasXfa(doc);
    const form = doc.getForm();
    const pageOfAnnot = pageMap(doc);

    const usable = [];
    let skipped = 0;
    form.getFields().forEach((field) => {
      const kind = kindOf(field);
      if (!kind) { skipped += 1; return; }
      usable.push({ field, kind, place: placeOf(field, pageOfAnnot) });
    });
    fieldCount = usable.length;
    const pages = doc.getPageCount();
    const pageText = `${pages} page${pages === 1 ? "" : "s"}`;

    if (!usable.length) {
      handler.setInfo(`${pageText} · no fillable form fields`);
      T.messages.warn(hadXfa
        ? "This is an Adobe XFA form with no standard fields, which only Adobe Acrobat or Reader can fill in."
        : "This PDF has no fillable form fields. It may be a scan or a flat document; you can still sign it with Sign PDF.");
      return;
    }

    // Top to bottom, left to right, page by page: the order people read the form in.
    usable.sort((a, b) => (a.place.page - b.place.page) || (b.place.y - a.place.y) || (a.place.x - b.place.x));
    let currentPage = -1;
    usable.forEach(({ field, kind, place }) => {
      if (place.page !== currentPage) {
        currentPage = place.page;
        list.append(el("h3", { class: "form-fields-page" }, place.page ? `Page ${place.page}` : "Other fields"));
      }
      const built = buildInput(field, kind);
      list.append(built.row);
      entries.push({ name: field.getName(), kind, read: built.read, initial: JSON.stringify(built.read()) });
    });

    $("formFieldsSummary").textContent =
      `${usable.length} field${usable.length === 1 ? "" : "s"} found.` +
      (skipped ? ` ${skipped} button or signature field${skipped === 1 ? " is" : "s are"} left as ${skipped === 1 ? "it is" : "they are"}.` : "") +
      (hadXfa ? " This form also has an Adobe XFA layer, which is removed; the standard fields are filled." : "");
    handler.setInfo(`${pageText} · ${usable.length} form field${usable.length === 1 ? "" : "s"}`);
    box.classList.remove("d-none");
  }

  function hasXfa(doc) {
    const acro = doc.catalog.lookup(PDFLib.PDFName.of("AcroForm"));
    return acro instanceof PDFLib.PDFDict && acro.has(PDFLib.PDFName.of("XFA"));
  }

  /** The texts drawing this field will need glyphs for. */
  function drawnTexts(field) {
    try {
      const kind = kindOf(field);
      if (kind === "text") return [field.getText() || ""];
      if (kind === "dropdown") return chosenTexts(field, choiceOptions(field));
      if (kind === "list") return choiceOptions(field).map((o) => o.text);
    } catch (_) { /* rich text and the like: not drawn here */ }
    return [];
  }

  /** Draw a field's appearance; a choice shows its text, not the value stored for it. */
  function drawField(field, font) {
    const kind = kindOf(field);
    if (kind !== "dropdown" && kind !== "list") {
      field.defaultUpdateAppearances(font);
      return;
    }
    const V = PDFLib.PDFName.of("V");
    const dict = field.acroField.dict;
    const stored = dict.get(V);
    const shown = chosenTexts(field, choiceOptions(field)).map((text) => PDFLib.PDFHexString.fromText(text));
    if (shown.length) dict.set(V, shown.length === 1 ? shown[0] : field.doc.context.obj(shown));
    try {
      field.defaultUpdateAppearances(font);
    } finally {
      if (stored) dict.set(V, stored);
    }
  }

  /**
   * Turn the form into page content: draw every field's current appearance on its page the
   * way a reader does (the appearance's box and matrix fitted to the field's rectangle), then
   * remove the fields. Fields the form hides stay out of sight. pdf-lib's own flatten() skips
   * the fitting, which moves or resizes some fields, and shows hidden ones.
   */
  function flattenForm(doc) {
    const N = (name) => PDFLib.PDFName.of(name);
    const { PDFDict, PDFArray, PDFStream, PDFName, PDFNumber, PDFRef } = PDFLib;
    const numbers = (array, fallback) => (array instanceof PDFArray
      ? array.asArray().map((_, i) => { const n = array.lookup(i); return n instanceof PDFNumber ? n.asNumber() : 0; })
      : fallback);
    for (const page of doc.getPages()) {
      const annots = page.node.lookup(N("Annots"));
      if (!(annots instanceof PDFArray)) continue;
      const kept = [];
      for (let i = 0; i < annots.size(); i++) {
        const annot = annots.lookup(i);
        if (!(annot instanceof PDFDict) || annot.lookup(N("Subtype")) !== N("Widget")) { kept.push(annots.get(i)); continue; }

        const flags = annot.lookup(N("F"));
        if (flags instanceof PDFNumber && (flags.asNumber() & (2 | 32))) continue; // Hidden, NoView
        const ap = annot.lookup(N("AP"));
        let normal = ap instanceof PDFDict ? ap.get(N("N")) : null;
        let look = normal ? doc.context.lookup(normal) : null;
        if (look instanceof PDFDict && !(look instanceof PDFStream)) {
          const state = annot.lookup(N("AS"));
          normal = state instanceof PDFName ? look.get(state) : null;
          look = normal ? doc.context.lookup(normal) : null;
        }
        const rect = numbers(annot.lookup(N("Rect")), null);
        if (!(look instanceof PDFStream) || !rect || rect.length !== 4) continue;

        const box = numbers(look.dict.lookup(N("BBox")), [0, 0, 0, 0]);
        const m = numbers(look.dict.lookup(N("Matrix")), [1, 0, 0, 1, 0, 0]);
        const xs = [];
        const ys = [];
        for (const [x, y] of [[box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]]) {
          xs.push(m[0] * x + m[2] * y + m[4]);
          ys.push(m[1] * x + m[3] * y + m[5]);
        }
        const left = Math.min(...xs);
        const bottom = Math.min(...ys);
        const w = Math.max(...xs) - left;
        const h = Math.max(...ys) - bottom;
        if (!(w > 0 && h > 0)) continue;
        const x0 = Math.min(rect[0], rect[2]);
        const y0 = Math.min(rect[1], rect[3]);
        const sx = Math.abs(rect[2] - rect[0]) / w;
        const sy = Math.abs(rect[3] - rect[1]) / h;
        look.dict.set(N("Type"), N("XObject"));
        look.dict.set(N("Subtype"), N("Form"));
        const ref = normal instanceof PDFRef ? normal : doc.context.register(look);
        const name = page.node.newXObject("Field", ref);
        page.pushOperators(
          PDFLib.pushGraphicsState(),
          PDFLib.concatTransformationMatrix(sx, 0, 0, sy, x0 - left * sx, y0 - bottom * sy),
          PDFLib.drawObject(name),
          PDFLib.popGraphicsState(),
        );
      }
      page.node.set(N("Annots"), doc.context.obj(kept));
    }
    doc.catalog.delete(N("AcroForm"));
    TrustPDFPageCopy.collectGarbage(doc.context); // the fields themselves are still objects of the file
  }

  T.lockables.push({
    lock() { inputs.forEach((input) => { input.dataset.wasDisabled = input.disabled ? "1" : ""; input.disabled = true; }); },
    unlock() { inputs.forEach((input) => { input.disabled = input.dataset.wasDisabled === "1"; }); },
  });

  const handler = T.initTool({
    files: {
      multiple: false,
      accept: "pdf",
      async onChange(files) {
        if (!files.length) { clearFields(); return; }
        T.messages.clear();
        T.busy("Reading the form…");
        try {
          await showFields(files[0]);
        } catch (error) {
          if (handler.getSingleFile() === files[0]) clearFields();
          throw error;
        } finally {
          T.idle();
        }
      },
    },
    busyText: "Filling in the form…",
    reset() {
      clearFields();
      flatten.checked = flattenDefault;
    },

    async process() {
      const file = handler.getSingleFile();
      if (!file) throw new T.ToolError("Please select a PDF file first.", { category: "no-file" });
      if (!fieldCount) throw new T.ToolError("This PDF has no fillable form fields to fill in or flatten.", { category: "no-fields" });

      handler.lock();
      T.lockables.forEach((item) => item.lock());

      const doc = await T.loadPdf(file);
      const form = doc.getForm();
      const texts = [];
      const exportValues = []; // [field, values] to store once the visible text is drawn
      let filled = 0;

      for (const entry of entries) {
        let field;
        try { field = form.getField(entry.name); } catch (_) { continue; }
        const value = entry.read();
        const values = [].concat(value).filter(Boolean);
        if (values.length) filled += 1;
        if (field.isReadOnly() || JSON.stringify(value) === entry.initial) continue;
        try {
          if (entry.kind === "text") {
            field.setText(value || undefined);
          } else if (entry.kind === "checkbox" && boxChoices(field)) {
            tickBox(field, value);
          } else if (entry.kind === "checkbox") {
            if (value) field.check(); else field.uncheck();
          } else if (!values.length) {
            field.clear();
          } else if (entry.kind === "radio") {
            field.select(value);
          } else {
            // pdf-lib draws, and stores, the text people see; the stored value is put right below.
            field.select(values);
            const options = choiceOptions(field);
            exportValues.push([field, values.map((text) => (options.find((o) => o.text === text) || { value: text }).value)]);
          }
        } catch (error) {
          throw new T.ToolError(`The field “${prettyName(entry.name)}” could not be filled in: ${error.message || error}`);
        }
      }

      // Some forms leave drawing the fields to the reader: what is stored may be missing or
      // out of date, so all of them are drawn here.
      const acroForm = doc.catalog.lookup(PDFLib.PDFName.of("AcroForm"));
      const needsDrawing = acroForm instanceof PDFLib.PDFDict && acroForm.lookup(PDFLib.PDFName.of("NeedAppearances")) === PDFLib.PDFBool.True;
      const toDraw = form.getFields().filter((field) => {
        const kind = kindOf(field);
        if (!kind || (kind === "checkbox" && boxChoices(field))) return false;
        return field.needsAppearancesUpdate() || (needsDrawing && kind !== "checkbox" && kind !== "radio");
      });
      toDraw.forEach((field) => texts.push(...drawnTexts(field)));

      // Plain Western text uses Helvetica; anything else (č, Greek, Cyrillic…) gets Noto Sans.
      const font = await T.textFont(doc, texts.join(" ") || "a");
      const touched = new Set(entries.filter((e) => JSON.stringify(e.read()) !== e.initial).map((e) => e.name));
      for (const field of toDraw) {
        try {
          drawField(field, font);
        } catch (error) {
          // An odd field the visitor did not change stays as it was; a changed one must show its answer.
          if (touched.has(field.getName())) {
            throw new T.ToolError(`The field “${prettyName(field.getName())}” could not be filled in: ${error.message || error}`);
          }
        }
      }
      exportValues.forEach(([field, values]) => {
        const stored = values.map((v) => PDFLib.PDFHexString.fromText(v));
        field.acroField.dict.set(PDFLib.PDFName.of("V"), stored.length === 1 ? stored[0] : doc.context.obj(stored));
      });
      if (needsDrawing) acroForm.delete(PDFLib.PDFName.of("NeedAppearances"));

      const flat = flatten.checked;
      if (flat) flattenForm(doc);
      doc.setModificationDate(new Date());

      const bytes = await doc.save({ updateFieldAppearances: false });
      T.finish(bytes, T.makeFilename(file.name, flat ? "flattened" : "filled"), {
        note: `${filled} of ${entries.length} field${entries.length === 1 ? "" : "s"} filled in.` +
          (flat ? " The form was flattened, so the answers are now part of the page and can no longer be edited." : " The fields can still be edited in any PDF reader."),
      });
    },
  });
})();
