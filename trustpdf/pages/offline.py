"""What the service worker (/sw.js) stores so the site works with no connection.

Nothing here is a hand-kept file list. The pages are rendered once and every static
file they mention is collected, so a new tool (its script, icon, libraries) is saved
for offline use the moment it is added to TOOLS and gets a template.

Three groups come out of it:

  core    - styles, scripts, icons and the PDF libraries of the tools. Stored on the
            first visit; with them every tool works offline except the ones below.
  extras  - larger libraries a tool loads only when needed (everything under
            static/vendor/: qpdf for passwords, the Unicode font). Stored when first
            used, when the visitor asks on /offline/, or when the app is installed.
  packs   - optional downloads the visitor picks on /offline/ (OCR engine and its
            language data): too big to store unasked.

Staff pages (the admin, the analytics dashboard) are never rendered here, so nothing
of theirs can end up in the list.
"""
import posixpath
import re
import threading
from pathlib import Path

from django.conf import settings
from django.contrib.staticfiles import finders
from django.contrib.staticfiles.storage import staticfiles_storage
from django.test import RequestFactory
from django.urls import resolve, reverse

from .guides import live_guides
from .tools import TOOLS

STATIC_CACHE = "trustpdf-static"
PAGE_CACHE = "trustpdf-pages"

# Directories under static/ whose files are optional packs, not stored unasked.
OCR_PREFIXES = ("vendor/tesseract-", "vendor/tessdata-")
ON_DEMAND_PREFIX = "vendor/"

OCR_LANGUAGES = {
    "eng": "English", "deu": "German", "fra": "French", "spa": "Spanish", "ita": "Italian",
    "por": "Portuguese", "nld": "Dutch", "pol": "Polish", "ces": "Czech", "slv": "Slovenian",
    "hrv": "Croatian",
}

_cache = {}
_building = threading.local()
_EMPTY = {"pages": [], "core": [], "extras": [], "core_size": 0, "extras_size": 0, "ocr": {"engine": [], "cores": {}, "languages": []}}


def offline_pages():
    """Paths of every public page, in the order they are fetched."""
    from .views import SITEMAP_PAGES

    pages = [reverse(name) for name, *_ in SITEMAP_PAGES] + [t["path"] for t in TOOLS]
    pages.append(reverse("pages:guides"))
    pages += [g["path"] for g in live_guides()]
    return list(dict.fromkeys(pages))


def _render(path, host, secure):
    """The HTML of a public page, produced without the middleware (so it is not counted as a visit)."""
    match = resolve(path)
    request = RequestFactory().get(path, HTTP_HOST=host, secure=secure)
    request.resolver_match = match
    response = match.func(request, *match.args, **match.kwargs)
    if hasattr(response, "render"):
        response.render()
    return response.content.decode()


def _read_static(name):
    """Text of a static file, by the name it is served under (hashed in production)."""
    try:
        with staticfiles_storage.open(name) as handle:
            return handle.read().decode("utf-8", "replace")
    except Exception:
        found = finders.find(name)
        return Path(found).read_text(encoding="utf-8", errors="replace") if found else ""


def _css_files(url):
    """Fonts and images a stylesheet pulls in with url(...): pages do not mention those."""
    prefix = settings.STATIC_URL
    out = []
    for ref in re.findall(r"url\(\s*['\"]?([^'\")]+)", _read_static(url[len(prefix):])):
        if ref.startswith(("data:", "http:", "https:", "//", "#")):
            continue
        target = posixpath.normpath(posixpath.join(posixpath.dirname(url), ref.split("?")[0].split("#")[0]))
        # Every browser with service workers reads woff2; the woff fallback is never requested.
        if target.startswith(prefix) and not target.endswith(".woff"):
            out.append(target)
    return out


def _static_dir(url):
    """Files of a static directory as [(url, size)], for packs whose pages name only the directory."""
    found = finders.find(url[len(settings.STATIC_URL):].strip("/"))
    if not found or not Path(found).is_dir():
        return []
    base = url.rstrip("/")
    return sorted((f"{base}/{f.name}", f.stat().st_size) for f in Path(found).iterdir() if f.is_file())


def _size(url):
    name = url[len(settings.STATIC_URL):]
    try:
        return staticfiles_storage.size(name)
    except Exception:
        found = finders.find(name)
        return Path(found).stat().st_size if found else 0


def _ocr_pack(files, directories):
    """Engine files, the two engine builds (the browser picks one) and one file per language."""
    cores, languages = {}, []
    for directory in directories:
        for url, size in _static_dir(directory):
            name = posixpath.basename(url)
            if name.endswith(".traineddata.gz"):
                code = name.split(".")[0]
                languages.append({"code": code, "name": OCR_LANGUAGES.get(code, code.upper()), "url": url, "size": size})
            elif name.endswith(".wasm.js"):
                cores["simd" if "simd" in name else "plain"] = {"url": url, "size": size}
    order = list(OCR_LANGUAGES)
    languages.sort(key=lambda l: (order.index(l["code"]) if l["code"] in order else len(order), l["name"]))
    return {
        "engine": [{"url": u, "size": _size(u)} for u in files],
        "cores": cores,
        "languages": languages,
    }


def offline_files(request):
    """{"pages", "core", "extras", "ocr"}: everything the service worker and /offline/ need.

    Built by rendering the pages, so it is kept until the list of pages changes.
    """
    if getattr(_building, "active", False):
        return _EMPTY  # /offline/ itself being rendered for the scan below
    pages = offline_pages()
    key = (settings.STATIC_URL, tuple(pages))  # a guide released today or in the admin changes it
    if not settings.DEBUG and key in _cache:
        return _cache[key]

    prefix = settings.STATIC_URL
    host, secure = request.get_host(), request.is_secure()
    attribute = re.compile(r'="(%s[^"\s?#]+)"' % re.escape(prefix))
    seen = dict()
    _building.active = True
    try:
        for path in pages:
            for url in attribute.findall(_render(path, host, secure)):
                seen.setdefault(url)
    finally:
        _building.active = False
    for url in [u for u in seen if u.endswith(".css")]:
        for extra in _css_files(url):
            seen.setdefault(extra)

    core, extras, ocr_files, ocr_dirs = [], [], [], []
    for url in seen:
        name = url[len(prefix):]
        is_file = bool(re.search(r"\.[A-Za-z][A-Za-z0-9]*$", name))
        if name.startswith(OCR_PREFIXES):
            (ocr_files if is_file else ocr_dirs).append(url)
        elif not is_file:
            continue  # a directory some script builds paths from; its files are cached when used
        elif name.startswith(ON_DEMAND_PREFIX):
            extras.append(url)
        else:
            core.append(url)

    result = {
        "pages": pages,
        "core": core,
        "extras": extras,
        "core_size": sum(_size(u) for u in core),
        "extras_size": sum(_size(u) for u in extras),
        "ocr": _ocr_pack(ocr_files, ocr_dirs),
    }
    _cache.clear()
    _cache[key] = result
    return result
