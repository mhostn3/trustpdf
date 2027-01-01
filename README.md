# TrustPDF

**TrustPDF** is a privacy-first, client-side PDF toolbox, released as open source under the AGPLv3 license.
Every tool runs entirely in your browser: **no uploads, no accounts, no cookies**.

🌐 Live: [https://www.trustpdf.net](https://www.trustpdf.net)

---

## 🚀 Tools

| Tool | What it does |
| --- | --- |
| **Merge PDF** | Combine several PDFs into one, in the order you choose |
| **Split PDF** | Extract pages by clicking thumbnails or typing ranges (`1-3,5,8-10`); optionally one PDF per page as a ZIP (also at `/tools/extract-pdf-pages/`) |
| **Rotate PDF Pages** | Rotate all pages or selected ones, with a live preview |
| **Remove PDF Pages** | Delete pages you don't need |
| **Reorder PDF Pages** | Drag page thumbnails into a new order |
| **PDF Metadata Viewer** | See title, author, producer, dates, and whether a hidden XMP stream exists |
| **Remove PDF Metadata** | One click strips document properties, XMP, EXIF/GPS in photos, thumbnails, application data and names on comments, then verifies the saved file |
| **PDF Metadata Editor** | Edit the fields, or strip all metadata (including XMP) before sharing |
| **Images to PDF** | Turn any number of images (JPG, PNG, WebP, GIF, BMP, AVIF; HEIC in Safari) into one PDF or one PDF each (original size, A4 or Letter, optional margins, optional size reduction, folder drop, sort by name); also at `/tools/jpg-to-pdf/` and `/tools/png-to-pdf/` |
| **Compress PDF** | Lossless restructuring, or strong/maximum compression that turns pages into JPEGs (for scans) |
| **Add Page Numbers** | Six positions, formats like `Page 1 of 10`, start number, page range; upright on rotated pages |
| **Watermark PDF** | Diagonal or horizontal text watermark with colour and opacity |
| **PDF to JPG** | Render pages of one or many PDFs to JPG or PNG at 72/150/300 DPI; several pages download as a ZIP (a folder per PDF) (PNG preset at `/tools/pdf-to-png/`) |
| **PDF to Text** | Extract text to a `.txt` file, with a preview and copy button |
| **Sign PDF** | Draw, type or upload a signature, drag it into place, optional date, optional on every page |
| **Fill PDF Form** | Lists the form's fields page by page (text, checkboxes, radio buttons, lists), fills them, optionally flattens; non-Latin answers get Noto Sans (flatten preset at `/tools/flatten-pdf/`) |
| **Compare PDF** | Text of two PDFs side by side (patience + Myers diff on lines, changed words marked), with a saved HTML report |
| **Crop PDF** | Drag an area on a preview, type margins in mm, or auto-trim white margins |
| **Protect PDF** | AES-256 encryption with open/owner passwords and print/copy/edit permissions (qpdf in WebAssembly) |
| **Unlock PDF** | Remove a known password and permission restrictions (qpdf) |
| **Redact PDF** | Black out areas by hand or find text, emails and phone numbers; marked pages are rebuilt as images so the hidden text is really gone |
| **OCR PDF** | Tesseract.js in the browser; adds an invisible text layer to scans, 11 languages, or plain text |
| **PDF to Word** | Writes a `.docx` with paragraphs, headings, bold/italic, or page images |

Features:

- 🔒 100% **client-side** processing with [pdf-lib](https://github.com/cantoo-scribe/pdf-lib), [PDF.js](https://mozilla.github.io/pdf.js/),
  [qpdf](https://github.com/qpdf/qpdf) (WebAssembly) and [Tesseract.js](https://github.com/naptha/tesseract.js); files never leave your device
- 🛡️ A strict `Content-Security-Policy` on every page makes that promise enforceable: scripts can only talk to the site itself and the analytics endpoint (`'wasm-unsafe-eval'` is allowed so qpdf and Tesseract can run; it does not allow `eval` or inline scripts)
- 🧭 No login, no storage, no cookies; all CSS, fonts and JS come from the site itself, nothing is loaded from other websites.
  The live site is delivered through Cloudflare's proxy, which sees visits (IP address, browser, page addresses) but never files
- 📱 Works on mobile and desktop, keyboard accessible
- 🧩 Built with Django, Bootstrap 5, pdf-lib, PDF.js and SortableJS
- 📴 Works offline after the first visit (a service worker caches the site's own files, never yours) and installs as an app; see `/offline/`. The offline file list is generated from the pages (`pages/offline.py`), so a new tool needs no entry anywhere
- 🔤 Watermarks in any Latin, Greek or Cyrillic text (č, š, ž included), with Noto Sans embedded when needed
- 🧵 Merge, Split and lossless Compress run in a Web Worker, so large files do not freeze the page

---

## 🛠 Project layout

```
trustpdf/                  Django project (manage.py lives here)
  trustpdf/settings.py     settings, security headers, CSP directives
  pages/tools.py           the list of tools and SEO text for every page
  pages/guides.py          the how-to guides under /guides/ (article bodies in pages/templates/guides/)
  pages/urls.py            routes: /, /about/, /privacy/, /cookies/, /terms/, /tools/<tool>/
  pages/templates/tools/   one small template per tool, all extending tool_base.html
  static/js/trustpdf-core.js   shared behaviour: file handling, errors, page ranges, download
  static/js/trustpdf-pages.js  thumbnail page picker (PDF.js)
  static/js/tools/<tool>.js    the logic of each tool
  static/js/pdfjs-<version>/   PDF.js picture decoders (wasm/ of the pdfjs-dist package); its cmaps/,
                               standard_fonts/ and iccs/ are in static/vendor/pdfjs-<version>/.
                               Update them together with pdf.min.js and pdf.worker.min.js
  static/vendor/               qpdf (wasm), Tesseract.js and its language data, served from this origin
deploy/trustpdf.sh         production deploy script (install as root, see Deployment)
deploy/nginx-trustpdf.conf, trustpdf.socket, trustpdf.service   reference nginx site and systemd units
tests/e2e/                 browser smoke test (Playwright)
```

Adding a tool means: an entry in `pages/tools.py` (including its how-to steps and FAQ), a template in
`pages/templates/tools/`, a script in `static/js/tools/`, and an icon and OG image
(`python scripts/make_tool_art.py <slug> "<Title>" "<subtitle>" <bootstrap-icon-codepoint>` draws both).

---

## 🔎 SEO and AI visibility

Every tool page carries a keyword-focused title and description, Open Graph/Twitter tags, visible
"How to" steps, an FAQ and related-tool links, plus matching JSON-LD (`WebApplication`, `HowTo`,
`FAQPage`, `BreadcrumbList`, `Organization`, `WebSite`), generated in `pages/seo.py`.

| URL | Purpose |
| --- | --- |
| `/sitemap.xml` | All pages, with their share images and the date each last changed (`updated` in `pages/tools.py` and `pages/guides.py`) |
| `/robots.txt` | Allows everything; names the search and AI crawlers (GPTBot, ClaudeBot, PerplexityBot, …) explicitly |
| `/llms.txt`, `/llms-full.txt` | Plain-text site map and full how-to/FAQ text for AI assistants ([llmstxt.org](https://llmstxt.org)) |
| `/manifest.webmanifest` | Installable web app |
| `/.well-known/security.txt` | Security contact |
| `/<INDEXNOW_KEY>.txt` | IndexNow ownership key (only when `INDEXNOW_KEY` is set) |

Optional `.env` settings: `GOOGLE_SITE_VERIFICATION`, `BING_SITE_VERIFICATION` (meta tags for Search
Console / Bing Webmaster Tools) and `INDEXNOW_KEY` (the deploy script then pings Bing, Yandex and others
with every URL after each deploy via `manage.py indexnow`).

---

## 💻 Local development

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt  # exact, checksummed versions (generated from requirements.in)
cp .env.example .env            # then set SECRET_KEY, DEBUG=True, ALLOWED_HOSTS=localhost,127.0.0.1
cd trustpdf
python manage.py migrate        # small SQLite database for the usage statistics and staff login
python manage.py runserver
```

Run the Django tests (routing, SEO tags, security headers) together with `check --deploy`:

```bash
scripts/test.sh          # from the repository root
scripts/test.sh --e2e    # also the browser smoke test below
git config core.hooksPath scripts/githooks   # optional: run scripts/test.sh before every push
```

Run the browser smoke test, which exercises every tool with real files
(needs Node, Playwright with Chromium, and Pillow for the fixtures):

```bash
python tests/e2e/make_fixtures.py
cd trustpdf && DEBUG=False python manage.py collectstatic --noinput && python manage.py runserver 127.0.0.1:8765 &
BASE_URL=http://127.0.0.1:8765 node tests/e2e/smoke.js
```

---

## 🚢 Deployment

The live site runs on an Oracle Cloud ARM server (aarch64, Ubuntu 26.04, Python 3.14):

```
visitor ─https─> Cloudflare proxy ─https (Origin certificate)─> nginx :443 ─unix:/run/trustpdf.sock─> gunicorn (Django + WhiteNoise)
```

- **Cloudflare** terminates the visitor's TLS, redirects http to https, and connects to the server with SSL mode
  "Full (strict)". Its bot protection, analytics, email obfuscation and Rocket Loader stay off; Django sends
  `Cache-Control: no-transform` on every page anyway, so Cloudflare does not change them.
- **nginx** ([`deploy/nginx-trustpdf.conf`](deploy/nginx-trustpdf.conf)) listens on 443 only, with a Cloudflare
  Origin certificate in `/etc/ssl/trustpdf/`. It restores the visitor's address from `CF-Connecting-IP`
  (accepted only from Cloudflare's address ranges) and passes it on as `X-Real-IP`, which the statistics and the
  login lockout use. The first entry of `X-Forwarded-For` is never trusted. The server hosts other sites, so the
  file has no `default_server` and the global `nginx.conf` is left alone.
- **gunicorn** is started by systemd socket activation ([`deploy/trustpdf.socket`](deploy/trustpdf.socket),
  [`deploy/trustpdf.service`](deploy/trustpdf.service)) on `/run/trustpdf.sock`, which only nginx may open.
- **Static files** are collected to `/var/www/trustpdf/static` (`STATIC_ROOT`) and served by WhiteNoise, not by
  nginx, so every file keeps the Content-Security-Policy that binds the web workers (hashed names, brotli/gzip,
  one-year caching).

Configuration comes from a `.env` file in the repository root; see [`.env.example`](.env.example) for
every variable. `check --deploy` should pass with no warnings.

[`deploy/trustpdf.sh`](deploy/trustpdf.sh) does a full deploy: pull, install the pinned packages, run checks
and tests, apply database migrations, collect static files, refresh the GeoIP database (monthly) and prune
old statistics, restart the systemd service, and verify the site answers 200 and sends its security
headers. If the health check fails it rolls back to the previous commit. The checks ask the server's own nginx
through 127.0.0.1, so they work before the DNS points at the server and are not hidden behind Cloudflare; once the
public address runs through Cloudflare, it also warns if Cloudflare sets a cookie or adds a script to the pages.

```bash
sudo install -o root -g root -m 755 deploy/trustpdf.sh /usr/local/sbin/trustpdf-deploy
sudo trustpdf-deploy
```

The script runs as root, so install it as a copy only root can change, as above, and do not run it from
the repository or through a link into it: the repository belongs to the app user and changes with every
pull. The script warns when it is not root-only, and when the repository holds a newer version of it
(read the difference, then run the install line again).

### Updating Python packages

`requirements.in` lists the packages the site needs, with version ranges. `requirements.txt` is generated
from it and pins every package and dependency to an exact version with checksums, so the server installs
exactly what was tested. To take newer releases, regenerate it, run the tests, and commit both files:

```bash
pip install uv
uv pip compile --universal --python-version 3.10 --generate-hashes --upgrade requirements.in -o requirements.txt
```

### Where the tests run

Tests run locally before pushing (`scripts/test.sh`) and on the server before every deploy
(`deploy/trustpdf.sh` stops if they fail). [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs the
same checks plus the browser smoke test on GitHub, but only when started by hand from the Actions tab
("Run workflow"), so pushes don't use up Actions minutes.

---

## 📜 License

This project is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**.

You may use, modify, share and self-host the code. If you run a modified version publicly you must
publish its source. See [`LICENSE`](LICENSE) and the
[full AGPLv3 text](https://www.gnu.org/licenses/agpl-3.0.html).

---

## 📈 Analytics

First-party, cookie-free statistics (the `analytics` app): page views are counted on the server, and
`static/js/trustpdf-analytics.js` sends button clicks, option changes and visible time to `/analytics/e/`
on the same site. No analytics company is involved, and Cloudflare's analytics is not used. IP addresses are never stored (visitors are a hash with a salt
that is replaced every quarter), bots and staff are left out, and events are kept for 13 months.
The script only reports names from the page as served, so file names and file contents can never be sent.
Nothing about your files is recorded. Details: [Privacy Policy](https://www.trustpdf.net/privacy/).

- Dashboard: `https://<site>/<ADMIN_PATH>/analytics/` (staff login; create one with `manage.py createsuperuser`).
- Leave your own browsers out: open `/analytics/ignore/` once on each device. Browsers that send Global Privacy Control are left out automatically.
- Locations come from the free [DB-IP](https://db-ip.com) City Lite database (`manage.py update_geoip`).
- Set `ANALYTICS_ENABLED=False` in `.env` to disable it on a self-hosted copy.

---

## 🙋‍♂️ Author and contributions

Created by [mhostn3](https://github.com/mhostn3). Pull requests are not accepted right now, but you are
welcome to [open an issue](https://github.com/mhostn3/trustpdf/issues) for bugs or suggestions, or fork
the repo for learning, self-hosting or private use.

Thanks for respecting the values of TrustPDF: **privacy, simplicity, and transparency**.
