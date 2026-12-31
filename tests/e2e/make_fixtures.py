"""Generate the small PDF and image fixtures used by smoke.js.

    python tests/e2e/make_fixtures.py

Writes into tests/e2e/fixtures/. Requires Pillow.
"""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).parent / "fixtures"
OUT.mkdir(exist_ok=True)


def make_pdf(path, n_pages, title):
    objs = []

    def add(obj):
        objs.append(obj)
        return len(objs)

    font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    page_ids, contents = [], []
    for i in range(n_pages):
        stream = f"BT /F1 48 Tf 72 700 Td (Page {i + 1}) Tj ET 0 0 1 rg 72 72 {100 * (i + 1)} 200 re f".encode()
        contents.append(add(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream"))
        page_ids.append(add(None))
    pages = add("<< /Type /Pages /Kids [" + " ".join(f"{p} 0 R" for p in page_ids) + f"] /Count {n_pages} >>")
    for p, c in zip(page_ids, contents):
        objs[p - 1] = (f"<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 595 842] /Contents {c} 0 R "
                       f"/Resources << /Font << /F1 {font} 0 R >> >> >>")
    # /Company is not a standard entry: Word writes such custom properties into its PDFs.
    info = add(f"<< /Title ({title}) /Author (Fixture Author) /Producer (Fixture Producer) /Company (Fixture Company) >>")
    xmp = (b"<?xpacket begin=''?><x:xmpmeta xmlns:x='adobe:ns:meta/'><rdf:RDF "
           b"xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'><rdf:Description "
           b"xmlns:dc='http://purl.org/dc/elements/1.1/'><dc:creator><rdf:Seq><rdf:li>Hidden XMP Author"
           b"</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end='w'?>")
    meta = add(f"<< /Type /Metadata /Subtype /XML /Length {len(xmp)} >>\nstream\n".encode() + xmp + b"\nendstream")
    catalog = add(f"<< /Type /Catalog /Pages {pages} 0 R /Metadata {meta} 0 R >>")

    out = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        body = obj if isinstance(obj, bytes) else obj.encode()
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += (f"trailer\n<< /Size {len(objs) + 1} /Root {catalog} 0 R /Info {info} 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n").encode()
    path.write_bytes(out)


def make_dirty_pdf(path, jpeg):
    """A one-page PDF carrying every kind of hidden data Remove PDF Metadata takes out,
    each marked with a word the smoke test looks for, plus the things it must keep
    (a comment's text, a form field's name, an attachment)."""
    objs = []

    def add(obj):
        objs.append(obj)
        return len(objs)

    def stream(head, body):
        return f"<< {head} /Length {len(body)} >>\nstream\n".encode() + body + b"\nendstream"

    font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    photo_xmp = add(stream("/Type /Metadata /Subtype /XML", b"<x:xmpmeta>PHOTOXMPSECRET</x:xmpmeta>"))
    photo = add(stream(f"/Type /XObject /Subtype /Image /Width 400 /Height 200 /ColorSpace /DeviceRGB "
                       f"/BitsPerComponent 8 /Filter /DCTDecode /Metadata {photo_xmp} 0 R", jpeg))
    content = add(stream("", b"BT /F1 24 Tf 72 760 Td (VISIBLE PAGE TEXT) Tj ET q 200 0 0 100 72 600 cm /Im1 Do Q"))
    thumb = add(stream("/Width 2 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", b"THUMBSECRET-OLD-PAGE"))
    private = add(stream("", b"AIPRIVATESECRET original artwork with hidden layers"))
    comment = add("<< /Type /Annot /Subtype /Text /Rect [300 700 320 720] /T (Reviewer Jane) "
                  "/Contents (KEEP-THIS-COMMENT) >>")
    field = add("<< /Type /Annot /Subtype /Widget /FT /Tx /T (keepfieldname) /V (kept value) /Rect [72 500 272 520] >>")
    page = add(None)
    pages = add(f"<< /Type /Pages /Kids [{page} 0 R] /Count 1 >>")
    objs[page - 1] = (f"<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 595 842] /Contents {content} 0 R "
                      f"/Resources << /Font << /F1 {font} 0 R >> /XObject << /Im1 {photo} 0 R >> >> "
                      f"/Annots [{comment} 0 R {field} 0 R] /Thumb {thumb} 0 R /LastModified (D:20240102030405Z) "
                      f"/PieceInfo << /Illustrator << /LastModified (D:20240102030405Z) /Private {private} 0 R >> >> >>")
    add(stream("", b"ORPHANSECRET text of a page that was deleted long ago"))  # nothing refers to this one
    attached = add(stream("/Type /EmbeddedFile", b"KEEP-THIS-ATTACHMENT"))
    filespec = add(f"<< /Type /Filespec /F (note.txt) /EF << /F {attached} 0 R >> >>")
    xmp = add(stream("/Type /Metadata /Subtype /XML",
                     b"<?xpacket begin=''?><x:xmpmeta xmlns:x='adobe:ns:meta/'><rdf:RDF "
                     b"xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'><rdf:Description "
                     b"xmlns:dc='http://purl.org/dc/elements/1.1/' xmlns:xmp='http://ns.adobe.com/xap/1.0/'>"
                     b"<dc:creator><rdf:Seq><rdf:li>Hidden XMP Author</rdf:li></rdf:Seq></dc:creator>"
                     b"<xmp:CreatorTool>Dirty Writer 9</xmp:CreatorTool></rdf:Description></rdf:RDF>"
                     b"</x:xmpmeta><?xpacket end='w'?>"))
    info = add("<< /Title (Dirty Draft v7) /Author (Dirty Author) /Company (Dirty Company) /Producer (Dirty Producer) "
               "/CreationDate (D:20240102030405Z) /Trapped /False >>")
    catalog = add(f"<< /Type /Catalog /Pages {pages} 0 R /Metadata {xmp} 0 R "
                  f"/AcroForm << /Fields [{field} 0 R] >> "
                  f"/Names << /EmbeddedFiles << /Names [(note.txt) {filespec} 0 R] >> >> >>")

    out = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        body = obj if isinstance(obj, bytes) else obj.encode()
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += (f"trailer\n<< /Size {len(objs) + 1} /Root {catalog} 0 R /Info {info} 0 R "
            f"/ID [<D1D2D3D4D5D6D7D8D1D2D3D4D5D6D7D8> <D1D2D3D4D5D6D7D8D1D2D3D4D5D6D7D8>] >>\n"
            f"startxref\n{xref}\n%%EOF\n").encode()
    path.write_bytes(out)


def make_redact_pdf(path):
    """Three pages; page 2 holds the secret and an email, and page 1 links to page 2,
    so a careless copy of page 1 would drag page 2 into the redacted file."""
    texts = ["Intro page with a link", "SECRET-ACCOUNT-12345 jane.doe@example.com", "Public page three"]
    objs = ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]  # 1
    contents = []
    for t in texts:
        stream = f"BT /F1 20 Tf 72 700 Td ({t}) Tj ET".encode()
        objs.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
        contents.append(len(objs))
    page_ids = [len(objs) + 1 + i for i in range(3)]
    pages_id = page_ids[-1] + 1
    link_id = pages_id + 1
    for i, c in enumerate(contents):
        annots = f" /Annots [{link_id} 0 R]" if i == 0 else ""
        objs.append(f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 595 842] /Contents {c} 0 R "
                    f"/Resources << /Font << /F1 1 0 R >> >>{annots} >>")
    objs.append("<< /Type /Pages /Kids [" + " ".join(f"{p} 0 R" for p in page_ids) + "] /Count 3 >>")
    objs.append(f"<< /Type /Annot /Subtype /Link /Rect [72 690 400 730] /Border [0 0 0] "
                f"/P {page_ids[0]} 0 R /Dest [{page_ids[1]} 0 R /XYZ 0 842 0] >>")
    objs.append(f"<< /Type /Catalog /Pages {pages_id} 0 R >>")
    out = b"%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        body = obj if isinstance(obj, bytes) else obj.encode()
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root {len(objs)} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    path.write_bytes(out)


def make_redact_shared_pdf(path):
    """Three pages drawn by form XObjects that all sit in ONE resource dictionary,
    inherited from the page tree (some producers and scanners write files like this).
    Copying page 1 as it is would also copy page 2's form, secret text included. Page 1 also
    carries private data of the drawing program with the whole document in it, as Illustrator
    writes it, and page XMP and a thumbnail."""
    texts = ["Shared intro page", "SHARED-SECRET-67890 lee@example.org", "Shared public three"]
    objs = ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]  # 1
    res_id = 2
    objs.append(None)  # 2: the shared resources, filled in below
    forms = []
    for t in texts:
        stream = f"BT /F1 20 Tf 72 700 Td ({t}) Tj ET".encode()
        objs.append(f"<< /Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources {res_id} 0 R "
                    f"/Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
        forms.append(len(objs))
    objs[res_id - 1] = ("<< /Font << /F1 1 0 R >> /XObject << "
                        + " ".join(f"/Fm{i + 1} {f} 0 R" for i, f in enumerate(forms)) + " >> >>")
    contents = []
    for i in range(3):
        stream = f"q /Fm{i + 1} Do Q".encode()
        objs.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
        contents.append(len(objs))
    objs.append(b"<< /Length 32 >>\nstream\nartwork of all: SHARED-SECRET-AI\nendstream")
    whole = len(objs)
    objs.append(b"<< /Type /Metadata /Subtype /XML /Length 24 >>\nstream\n<x>SHARED-SECRET-XMP</x> \nendstream")
    objs.append(b"<< /Width 19 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 19 >>\nstream\nSHARED-SECRET-THUMB\nendstream")
    hidden = (f" /PieceInfo << /Illustrator << /LastModified (D:20240102030405Z) /Private {whole} 0 R >> >>"
              f" /Metadata {whole + 1} 0 R /Thumb {whole + 2} 0 R")
    page_ids = [len(objs) + 1 + i for i in range(3)]
    pages_id = page_ids[-1] + 1
    for i, c in enumerate(contents):
        objs.append(f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 595 842] /Contents {c} 0 R{hidden if i == 0 else ''} >>")
    objs.append(f"<< /Type /Pages /Kids [{' '.join(f'{p} 0 R' for p in page_ids)}] /Count 3 "
                f"/Resources {res_id} 0 R >>")
    objs.append(f"<< /Type /Catalog /Pages {pages_id} 0 R >>")
    out = b"%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        body = obj if isinstance(obj, bytes) else obj.encode()
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root {len(objs)} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    path.write_bytes(out)


def make_redact_form_pdf(path):
    """Three pages; page 2 holds a filled-in form field. A "Reset" button on page 1
    lists that field in its action (and in a mouse-up action), so copying page 1 as
    it is would bring the field, and the value typed on page 2, into the new file.
    Page 1 also draws through an old-style form XObject that has no resources of its
    own and borrows the page's font /F2, which must survive the pruning."""
    texts = ["Form intro page", "Form page two", "Form public three"]
    secret = "FORM-SECRET-24680 kim@example.org"
    objs = ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]  # 1

    def stream(extra, body):
        data = body.encode()
        objs.append(f"<< {extra}/Length {len(data)} >>\nstream\n".encode() + data + b"\nendstream")
        return len(objs)

    legacy = stream("/Type /XObject /Subtype /Form /BBox [0 0 595 842] ", "BT /F2 14 Tf 72 600 Td (legacy form text) Tj ET")
    contents = [stream("", f"BT /F1 20 Tf 72 700 Td ({t}) Tj ET" + (" q /Fm1 Do Q" if i == 0 else ""))
                for i, t in enumerate(texts)]
    look = stream("/Type /XObject /Subtype /Form /BBox [0 0 300 20] /Resources << /Font << /F1 1 0 R >> >> ",
                  f"BT /F1 10 Tf 2 6 Td ({secret}) Tj ET")
    page_ids = [len(objs) + 1 + i for i in range(3)]
    pages_id = page_ids[-1] + 1
    field_id, button_id, form_id = pages_id + 1, pages_id + 2, pages_id + 3
    for i, c in enumerate(contents):
        res = "/Font << /F1 1 0 R /F2 1 0 R >> /XObject << /Fm1 %d 0 R >>" % legacy if i == 0 else "/Font << /F1 1 0 R >>"
        annots = {0: f" /Annots [{button_id} 0 R]", 1: f" /Annots [{field_id} 0 R]"}.get(i, "")
        objs.append(f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 595 842] /Contents {c} 0 R "
                    f"/Resources << {res} >>{annots} >>")
    objs.append("<< /Type /Pages /Kids [" + " ".join(f"{p} 0 R" for p in page_ids) + "] /Count 3 >>")
    objs.append(f"<< /Type /Annot /Subtype /Widget /FT /Tx /T (account) /V ({secret}) /Rect [72 600 372 620] "
                f"/P {page_ids[1]} 0 R /AP << /N {look} 0 R >> >>")
    objs.append(f"<< /Type /Annot /Subtype /Widget /FT /Btn /Ff 65536 /T (reset) /Rect [72 500 172 520] /P {page_ids[0]} 0 R "
                f"/A << /S /ResetForm /Fields [{field_id} 0 R] >> /AA << /U << /S /Hide /T {field_id} 0 R >> >> >>")
    objs.append(f"<< /Fields [{field_id} 0 R {button_id} 0 R] >>")
    objs.append(f"<< /Type /Catalog /Pages {pages_id} 0 R /AcroForm {form_id} 0 R >>")
    out = b"%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        body = obj if isinstance(obj, bytes) else obj.encode()
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root {len(objs)} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    path.write_bytes(out)


def make_text_pdf(path, pages):
    """A PDF with real lines of text: `pages` is a list of pages, each a list of lines."""
    objs = []

    def add(obj):
        objs.append(obj)
        return len(objs)

    font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    page_ids, contents = [], []
    for lines in pages:
        text = " ".join(f"1 0 0 1 72 {760 - 24 * i} Tm ({line}) Tj" for i, line in enumerate(lines))
        stream = f"BT /F1 12 Tf {text} ET".encode()
        contents.append(add(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream"))
        page_ids.append(add(None))
    tree = add("<< /Type /Pages /Kids [" + " ".join(f"{p} 0 R" for p in page_ids) + f"] /Count {len(pages)} >>")
    for p, c in zip(page_ids, contents):
        objs[p - 1] = (f"<< /Type /Page /Parent {tree} 0 R /MediaBox [0 0 595 842] /Contents {c} 0 R "
                       f"/Resources << /Font << /F1 {font} 0 R >> >> >>")
    add(f"<< /Type /Catalog /Pages {tree} 0 R >>")

    out = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + (obj if isinstance(obj, bytes) else obj.encode()) + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root {len(objs)} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    path.write_bytes(out)


make_pdf(OUT / "five pages.pdf", 5, "Five Pages")
make_redact_pdf(OUT / "redact.pdf")
make_redact_shared_pdf(OUT / "redact-shared.pdf")
make_redact_form_pdf(OUT / "redact-form.pdf")
make_pdf(OUT / "three.pdf", 3, "Three")
(OUT / "not-a-pdf.pdf").write_bytes(b"hello, this is not a pdf")
# Opens in PDF readers, but the page tree's /Type is misspelt, which pdf-lib cannot copy
# pages from (same length, so the cross-reference offsets stay right). Merge repairs it with qpdf.
three = (OUT / "three.pdf").read_bytes()
(OUT / "damaged-pages.pdf").write_bytes(three.replace(b"/Type /Pages", b"/Typo /Pages", 1))
# Opens in PDF readers, but pdf-lib stops with "t.ascend is not a function": the pages'
# /Parent points at the Info dictionary instead of the page tree, and the catalog has no /Type.
# The site rebuilds the page tree itself (TrustPDFPageCopy.fixPageTree), no qpdf needed.
_wrong = three.replace(b"/Parent 8 0 R", b"/Parent 9 0 R").replace(b"<< /Type /Catalog", b"<< /Typo /Catalog", 1)
(OUT / "wrong-parent.pdf").write_bytes(_wrong)
for name, fmt, size in [("photo.jpg", "JPEG", (640, 480)), ("tall.png", "PNG", (300, 900))]:
    im = Image.new("RGB", size, (200, 80, 80))
    ImageDraw.Draw(im).rectangle([20, 20, size[0] - 20, size[1] - 20], outline=(0, 0, 0), width=10)
    im.save(OUT / name, fmt)
# A phone photo: stored lying on its side with an EXIF note to turn it (orientation 6),
# the camera and GPS position in EXIF, a comment, and data appended after the picture
# (phones add depth maps or the video of a "motion photo" there). The red block is at the
# top left of the stored pixels, so it must be at the top right once the photo is upright.
phone = Image.new("RGB", (400, 200), "white")
ImageDraw.Draw(phone).rectangle([0, 0, 199, 99], fill=(220, 0, 0))
exif = Image.Exif()
exif[0x0112] = 6               # Orientation: turn 90 degrees clockwise to view
exif[0x010F] = "SECRETCAM"     # Make
exif.get_ifd(0x8825)[2] = (46.0, 3.0, 5.0)  # GPSLatitude
phone.save(OUT / "phone-photo.jpg", "JPEG", quality=90, exif=exif, comment=b"SECRETCOMMENT")
with open(OUT / "phone-photo.jpg", "ab") as fh:
    fh.write(b"TRAILERSECRET-MOTION-VIDEO" * 4)
make_dirty_pdf(OUT / "dirty.pdf", (OUT / "phone-photo.jpg").read_bytes())

# Bulk Images to PDF: formats the browser has to redraw (each a different size, so the
# pages tell which is which), numbered scans to sort, and a large phone photo lying on
# its side (3000 x 2000 stored, EXIF orientation 6) for the "Smaller file" setting.
for name, fmt, size in [("web.webp", "WEBP", (320, 200)), ("anim.gif", "GIF", (210, 110)), ("bitmap.bmp", "BMP", (120, 160))]:
    Image.new("RGB", size, (60, 120, 200)).save(OUT / name, fmt)
for name, width in [("scan 10.png", 110), ("scan 2.png", 102), ("Scan 1.png", 101)]:
    Image.new("RGB", (width, 100), "white").save(OUT / name, "PNG")
big = Image.effect_noise((3000, 2000), 30).convert("RGB")
ImageDraw.Draw(big).rectangle([0, 0, 1499, 999], fill=(220, 0, 0))
big_exif = Image.Exif()
big_exif[0x0112] = 6
big_exif[0x010F] = "SECRETCAM"
big.save(OUT / "big-photo.jpg", "JPEG", quality=92, exif=big_exif)
make_pdf(OUT / "two.pdf", 2, "Two")

# A "scanned" PDF made of two high-resolution photos, for Compress PDF.
pages = []
for shade in (180, 120):
    im = Image.effect_noise((1700, 2200), 40).convert("RGB")
    overlay = Image.new("RGB", im.size, (shade, 150, 220 - shade))
    pages.append(Image.blend(im, overlay, 0.5))
pages[0].save(OUT / "photo-heavy.pdf", "PDF", resolution=200, quality=95, save_all=True, append_images=pages[1:])
# Text, a link, a large JPEG photo and a lossless picture with a transparency mask on one
# page: Compress PDF "Balanced" must shrink the pictures and leave the rest alone.
def make_mixed_pdf(path):
    import io
    import zlib

    def noisy(size, colour):
        return Image.blend(Image.effect_noise(size, 40).convert("RGB"), Image.new("RGB", size, colour), 0.5)

    jpeg = io.BytesIO()
    noisy((2400, 1680), (170, 140, 60)).save(jpeg, "JPEG", quality=95)
    jpeg = jpeg.getvalue()
    # The data of a PNG file is exactly what a PDF stores with /Predictor 15: rows with PNG filters.
    png = io.BytesIO()
    noisy((600, 600), (60, 140, 200)).save(png, "PNG")
    png, flat, at = png.getvalue(), b"", 8
    while at < len(png):
        size = int.from_bytes(png[at:at + 4], "big")
        if png[at + 4:at + 8] == b"IDAT":
            flat += png[at + 8:at + 8 + size]
        at += size + 12
    mask = zlib.compress(Image.linear_gradient("L").resize((600, 600)).tobytes())
    content = (b"BT /F1 24 Tf 72 780 Td (Balanced fixture text) Tj ET "
               b"q 500 0 0 350 48 400 cm /Im1 Do Q q 200 0 0 200 48 150 cm /Im2 Do Q")

    def stream(head, data):
        return f"<< {head} /Length {len(data)} >>\nstream\n".encode() + data + b"\nendstream"

    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Annots [9 0 R] "
        b"/Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R /Im2 7 0 R >> >> >>",
        stream("", content),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        stream("/Type /XObject /Subtype /Image /Width 2400 /Height 1680 /ColorSpace /DeviceRGB "
               "/BitsPerComponent 8 /Filter /DCTDecode", jpeg),
        stream("/Type /XObject /Subtype /Image /Width 600 /Height 600 /ColorSpace /DeviceRGB "
               "/BitsPerComponent 8 /Filter /FlateDecode /SMask 8 0 R "
               "/DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns 600 >>", flat),
        stream("/Type /XObject /Subtype /Image /Width 600 /Height 600 /ColorSpace /DeviceGray "
               "/BitsPerComponent 8 /Filter /FlateDecode", mask),
        b"<< /Type /Annot /Subtype /Link /Rect [72 770 330 800] /Border [0 0 0] "
        b"/A << /S /URI /URI (https://example.com/kept-link) >> >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + obj + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    out += "".join(f"{o:010d} 00000 n \n" for o in offsets).encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    Path(path).write_bytes(bytes(out))


make_mixed_pdf(OUT / "mixed.pdf")
# A one-page "scan": rendered text as an image, for OCR.
from PIL import ImageFont
scan = Image.new("RGB", (1240, 1754), "white")
d = ImageDraw.Draw(scan)
try:
    f = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 44)
except OSError:
    f = ImageFont.load_default()
for i, line in enumerate(["TrustPDF OCR fixture", "The quick brown fox jumps", "over the lazy dog 12345"]):
    d.text((120, 200 + i * 90), line, fill="black", font=f)
scan.save(OUT / "scan.pdf", "PDF", resolution=150)
print("fixtures written to", OUT)

# Two versions of a contract for Compare PDF: one line edited, one removed, one added,
# and the second page untouched but for capital letters.
_CLAUSES = [f"Clause {n}: the parties agree on term number {n}." for n in range(1, 9)]
make_text_pdf(OUT / "compare-a.pdf", [
    ["Rental agreement", "The rent is 900 euros per month.", *_CLAUSES, "The deposit is two months of rent.", "Pets are not allowed."],
    ["Signed in Ljubljana", "Landlord and tenant"],
])
make_text_pdf(OUT / "compare-b.pdf", [
    ["Rental agreement", "The rent is 950 euros per month.", *_CLAUSES, "The deposit is two months of rent.",
     "The tenant pays for electricity."],
    ["Signed in LJUBLJANA", "Landlord and tenant"],
])


# Files that once came out wrong, one kind per file.
def write_objects(path, objs, root):
    """Write numbered objects (str, or bytes for streams) as a PDF; `root` is the catalog's number."""
    out = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + (obj if isinstance(obj, bytes) else obj.encode()) + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    out += "".join(f"{off:010d} 00000 n \n" for off in offsets).encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root {root} 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    path.write_bytes(out)


def stream_object(head, body):
    return f"<< {head} /Length {len(body)} >>\nstream\n".encode() + body + b"\nendstream"


def make_page_pdf(path, content, page_extra=""):
    """One page with the given content; fonts F1 (Helvetica) and F2 (Helvetica-Bold)."""
    write_objects(path, [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] {page_extra} /Contents 4 0 R "
        "/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>",
        stream_object("", content.encode()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    ], 1)


# A form that arrives partly filled in: a drop-down that stores "SI" for "Slovenia", one that
# takes answers of one's own, a yes/no pair under one name, and a field that is hidden.
def make_prefilled_form(path):
    def look(body, w=200):
        return stream_object(f"/Type /XObject /Subtype /Form /BBox [0 0 {w} 20] /Resources << /Font << /F1 5 0 R >> >>", body)

    def text(value):
        return look(f"/Tx BMC BT /F1 11 Tf 2 6 Td ({value}) Tj ET EMC".encode())

    def widget(y, extra, w=200):
        return f"<< /Type /Annot /Subtype /Widget /P 3 0 R /Rect [72 {y} {72 + w} {y + 20}] /DA (/F1 11 Tf 0 g) {extra} >>"

    write_objects(path, [
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R 7 0 R 8 0 R 11 0 R] /DA (/F1 0 Tf 0 g) "
        "/DR << /Font << /F1 5 0 R >> >> >> >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << >> "
        "/Annots [6 0 R 7 0 R 9 0 R 10 0 R 11 0 R] >>",
        stream_object("", b""),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        widget(740, "/F 4 /FT /Ch /Ff 131072 /T (country) /Opt [[(SI) (Slovenia)] [(AT) (Austria)]] /V (SI) /AP << /N 12 0 R >>"),
        widget(700, "/F 4 /FT /Ch /Ff 393216 /T (colour) /Opt [(Red) (Blue)] /V (Own purple) /AP << /N 13 0 R >>"),
        "<< /FT /Btn /T (agree) /V /No /Kids [9 0 R 10 0 R] >>",
        widget(660, "/F 4 /Parent 8 0 R /AS /Off /AP << /N << /Yes 14 0 R /Off 15 0 R >> >>", 20),
        widget(630, "/F 4 /Parent 8 0 R /AS /No /AP << /N << /No 14 0 R /Off 15 0 R >> >>", 20),
        widget(600, "/F 2 /FT /Tx /T (internal) /V (HIDDEN NOTE) /AP << /N 16 0 R >>"),
        text("Slovenia"), text("Own purple"),
        look(b"4 4 12 12 re f", 20), look(b"", 20),
        text("HIDDEN NOTE"),
    ], 1)


make_prefilled_form(OUT / "prefilled-form.pdf")

# A landscape page stored sideways: /Rotate 90 and text running up the page.
make_page_pdf(OUT / "sideways.pdf", "BT /F2 24 Tf 0 1 -1 0 80 60 Tm (Sideways title) Tj ET " + " ".join(
    f"BT /F1 11 Tf 0 1 -1 0 {130 + 40 * i} 60 Tm (Line number {i + 1} of this page.) Tj ET" for i in range(5)), "/Rotate 90")

# Two columns, each written from top to bottom, and a line in bold.
make_page_pdf(OUT / "columns.pdf", "BT /F2 11 Tf 60 780 Td (Bold opening line) Tj ET " + " ".join(
    f"BT /F1 10 Tf {60 + 260 * c} {700 - 14 * i} Td ({side} column line {i + 1}) Tj ET"
    for c, side in enumerate(["Left", "Right"]) for i in range(8)))

# A name and an address that change font half-way, after a run of narrow and wide letters.
make_page_pdf(OUT / "split-words.pdf",
              "BT /F1 12 Tf 60 700 Td (illi illi illi Jo) Tj /F2 12 Tf (hn ) Tj /F1 12 Tf (Smith WWWWWWWW at john.sm) Tj "
              "/F2 12 Tf (ith@example.) Tj /F1 12 Tf (com) Tj ET")

# A crop box larger than the page: readers show the page only.
make_page_pdf(OUT / "large-cropbox.pdf", "BT /F1 24 Tf 72 700 Td (Large crop box) Tj ET", "/CropBox [-50 -60 700 900]")

# The first part of a download that broke off.
_whole = (OUT / "five pages.pdf").read_bytes()
(OUT / "cut-off.pdf").write_bytes(_whole[:_whole.index(b"4 0 obj")] + _whole[_whole.index(b"11 0 obj"):_whole.index(b"xref\n")])
(OUT / "photo.heic").write_bytes(b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00heicmif1")

# Pages of different sizes.
write_objects(OUT / "two-sizes.pdf", [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1190 1684] /Resources << >> >>",
], 1)


def make_hidden_pictures_pdf(path, jpeg):
    """Photos whose hidden data is easy to overlook: a JPEG packed once more with Flate, a JPEG
    whose filter name is an object of its own, a JPEG 2000 file with an XMP box, and picture
    XMP without /Type. The last picture is damaged, so it cannot be checked."""
    import io
    import struct
    import zlib

    buf = io.BytesIO()
    Image.new("RGB", (40, 20), (0, 120, 0)).save(buf, "JPEG2000")
    jp2 = buf.getvalue()
    at = jp2.index(b"jp2c") - 4
    note = b"\xbe\x7a\xcf\xcb\x97\xa9\x42\xe8\x9c\x71\x99\x94\x91\xe3\xaf\xac<x>SECRETJP2</x>"
    jp2 = jp2[:at] + struct.pack(">I", 8 + len(note)) + b"uuid" + note + jp2[at:]
    image = "/Type /XObject /Subtype /Image /ColorSpace /DeviceRGB /BitsPerComponent 8 "
    write_objects(path, [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject "
        "<< /Im1 5 0 R /Im2 6 0 R /Im3 7 0 R /Im4 10 0 R >> >> >>",
        stream_object("", b"q 200 0 0 100 50 700 cm /Im1 Do Q q 200 0 0 100 50 500 cm /Im2 Do Q "
                          b"q 200 0 0 100 50 300 cm /Im3 Do Q"),
        stream_object(image + "/Width 400 /Height 200 /Filter [/FlateDecode /DCTDecode] /DecodeParms [null null]", zlib.compress(jpeg)),
        stream_object(image + "/Width 400 /Height 200 /Filter 8 0 R /Metadata 9 0 R", jpeg),
        stream_object(image + "/Width 40 /Height 20 /Filter /JPXDecode", jp2),
        "/DCTDecode",
        stream_object("/Subtype /XML", b"<x>PHOTOXMPSECRET</x>"),
        stream_object(image + "/Width 4 /Height 4 /Filter /DCTDecode", b"not a picture"),
    ], 1)


make_hidden_pictures_pdf(OUT / "hidden-pictures.pdf", (OUT / "phone-photo.jpg").read_bytes())
# A photo with a stray byte between its blocks: browsers show it, but the hidden data cannot be
# taken out block by block.
photo = (OUT / "phone-photo.jpg").read_bytes()
second = 2 + 2 + int.from_bytes(photo[4:6], "big")
(OUT / "odd-photo.jpg").write_bytes(photo[:second] + b"\x00" + photo[second:])


def make_decoders_pdf(path):
    """What PDF.js needs extra files for: a black-and-white scan (JBIG2) with a black block in the
    left half, and Japanese text in a font that is not in the file (a predefined character map)."""
    import io
    import struct

    from PIL import TiffImagePlugin

    scan = Image.new("1", (400, 200), 0)  # in fax coding 1 is ink, so drawn as a negative
    ImageDraw.Draw(scan).rectangle([0, 0, 199, 199], fill=1)
    buf = io.BytesIO()
    TiffImagePlugin.STRIP_SIZE = 1 << 20  # one strip
    scan.save(buf, "TIFF", compression="group4")
    tiff = Image.open(io.BytesIO(buf.getvalue()))
    start, size = tiff.tag_v2[273][0], tiff.tag_v2[279][0]
    fax = buf.getvalue()[start:start + size]  # a JBIG2 generic region can hold the same fax coding

    def segment(number, kind, data):
        return struct.pack(">IBBBI", number, kind, 0, 1, len(data)) + data

    jbig2 = (segment(0, 48, struct.pack(">IIIIBH", 400, 200, 0, 0, 0, 0))
             + segment(1, 38, struct.pack(">IIIIBB", 400, 200, 0, 0, 0, 1) + fax))
    write_objects(path, [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> "
        "/Font << /F1 6 0 R >> >> >>",
        stream_object("", b"q 400 0 0 200 50 600 cm /Im1 Do Q BT /F1 20 Tf 60 500 Td <65E5672C8A9E> Tj ET"),
        stream_object("/Type /XObject /Subtype /Image /Width 400 /Height 200 /ColorSpace /DeviceGray "
                      "/BitsPerComponent 1 /Filter /JBIG2Decode", jbig2),
        "<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3-UniJIS-UTF16-H /Encoding /UniJIS-UTF16-H /DescendantFonts [7 0 R] >>",
        "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) "
        "/Ordering (Japan1) /Supplement 2 >> /FontDescriptor 8 0 R >>",
        "<< /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 6 /FontBBox [-123 -257 1001 910] /ItalicAngle 0 "
        "/Ascent 709 /Descent -241 /CapHeight 709 /StemV 69 >>",
    ], 1)


make_decoders_pdf(OUT / "decoders.pdf")
