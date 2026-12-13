import datetime
import hashlib
import json
import re

from django.conf import settings
from django.http import Http404, HttpResponse, JsonResponse
from django.template.loader import render_to_string
from django.urls import reverse
from django.views.decorators.cache import cache_control
from django.views.generic import TemplateView

from . import offline, seo
from .seo import absolute_static, absolute_url
from .guides import GUIDES_PAGE, guides_for_tool, is_live, live_guides, release_date
from .tools import MAIN_TOOLS, TOOLS, STATIC_PAGES, HOME_FAQ_ITEMS, tools_by_group


class PageView(TemplateView):
    """Static page with SEO context taken from STATIC_PAGES."""

    page_key = None
    schema_type = "WebPage"

    def get_context_data(self, **kwargs):
        context = super().get_context_data(**kwargs)
        page = STATIC_PAGES[self.page_key]
        url = absolute_url(self.request.path)
        context.update(page)
        context["canonical_url"] = url
        context["og_image"] = absolute_static(page["og_image"])
        if self.page_key == "index":
            context["json_ld"] = seo.home_graph()
            context["tool_groups"] = tools_by_group()
            context["home_faq"] = HOME_FAQ_ITEMS
            context["guides"] = live_guides()
        else:
            context["json_ld"] = seo.page_graph(url, page["seo_title"], page["meta_description"], self.schema_type)
        return context


class ToolView(TemplateView):
    tool = None

    def get_context_data(self, **kwargs):
        context = super().get_context_data(**kwargs)
        tool = self.tool
        context.update({
            "tool": tool,
            "tool_guides": guides_for_tool(tool),
            "seo_title": tool["seo_title"],
            "meta_description": tool["meta_description"],
            "meta_keywords": tool["keywords"],
            "canonical_url": absolute_url(tool["path"]),
            "og_title": tool["seo_title"],
            "og_description": tool["og_description"],
            "og_image": absolute_static(tool["og_image"]),
            "tool_script": f"js/tools/{tool['script']}.js",
            "json_ld": seo.tool_graph(tool),
        })
        return context


class GuideIndexView(TemplateView):
    template_name = "guides_index.html"

    def get_context_data(self, **kwargs):
        context = super().get_context_data(**kwargs)
        page = GUIDES_PAGE
        guides = live_guides()
        context.update(page)
        context.update({
            "guides": guides,
            "canonical_url": absolute_url("/guides/"),
            "og_image": absolute_static(page["og_image"]),
            "json_ld": seo.guides_index_graph(guides, page["seo_title"], page["meta_description"]),
        })
        return context


_READING_MINUTES = {}


def reading_minutes(guide):
    """Minutes to read a guide's article, at about 220 words a minute."""
    if guide["slug"] not in _READING_MINUTES:
        text = re.sub(r"<[^>]+>", " ", render_to_string(guide["template_name"], {"guide": guide}))
        _READING_MINUTES[guide["slug"]] = max(1, round(len(text.split()) / 220))
    return _READING_MINUTES[guide["slug"]]


class GuideView(TemplateView):
    template_name = "guide.html"
    guide = None

    def get(self, request, *args, **kwargs):
        if not is_live(self.guide):
            raise Http404("This guide is not published yet.")
        return super().get(request, *args, **kwargs)

    def get_context_data(self, **kwargs):
        context = super().get_context_data(**kwargs)
        guide = self.guide
        published = release_date(guide)
        if published != guide["published"]:
            # Released on another day from the admin: show that date.
            updated = published if guide["updated"] == guide["published"] else max(guide["updated"], published)
            guide = {**guide, "published": published, "updated": updated}
        context.update({
            "guide": guide,
            "seo_title": guide["seo_title"],
            "meta_description": guide["meta_description"],
            "canonical_url": absolute_url(guide["path"]),
            "og_title": guide["title"],
            "og_type": "article",
            "og_description": guide["description"],
            "og_image": absolute_static(guide["og_image"]),
            "json_ld": seo.guide_graph(guide),
            "reading_minutes": reading_minutes(guide),
            "other_guides": [g for g in live_guides() if g["slug"] != guide["slug"]][:4],
        })
        return context


# ------------------ #
#      Site Map      #
# ------------------ #

SITEMAP_PAGES = [
    # (url name, priority, changefreq)
    ("pages:index", "1.0", "weekly"),
    ("pages:about", "0.5", "yearly"),
    ("pages:offline", "0.6", "monthly"),
    ("pages:privacy_tools", "0.4", "monthly"),
    ("pages:privacy", "0.3", "yearly"),
    ("pages:cookies", "0.3", "yearly"),
    ("pages:terms", "0.3", "yearly"),
]


def sitemap_urls():
    """Every public page as (absolute url, priority, changefreq, image or None)."""
    entries = [(absolute_url(reverse(name)), prio, freq, None) for name, prio, freq in SITEMAP_PAGES]
    entries += [(absolute_url(t["path"]), "0.9", "monthly", t) for t in TOOLS]
    entries.append((absolute_url(reverse("pages:guides")), "0.7", "weekly", None))
    entries += [(absolute_url(g["path"]), "0.7", "monthly", g) for g in live_guides()]
    return entries


@cache_control(max_age=3600, public=True)
def sitemap_xml_view(request):
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"'
        ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    ]
    for url, priority, changefreq, item in sitemap_urls():
        lines += ["  <url>", f"    <loc>{url}</loc>", f"    <changefreq>{changefreq}</changefreq>", f"    <priority>{priority}</priority>"]
        if item:
            lines += ["    <image:image>", f"      <image:loc>{absolute_static(item['og_image'])}</image:loc>", "    </image:image>"]
        lines.append("  </url>")
    lines.append("</urlset>")
    return HttpResponse("\n".join(lines) + "\n", content_type="application/xml")


# Crawlers of search engines and AI assistants. Everything on the site is
# public, so all are allowed; they are named so it is explicit, and so a
# site owner who wants to opt one out later only has to change one line.
AI_AND_SEARCH_CRAWLERS = [
    "Googlebot", "Google-Extended", "Bingbot", "DuckDuckBot", "DuckAssistBot", "Applebot", "Applebot-Extended",
    "YandexBot", "GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "Claude-User",
    "PerplexityBot", "Perplexity-User", "MistralAI-User", "Amazonbot", "meta-externalagent", "CCBot", "cohere-ai",
]


@cache_control(max_age=86400, public=True)
def robots_txt_view(request):
    lines = [
        "# TrustPDF: free PDF tools that run in the browser. Everything here is public.",
        "# Search engines and AI assistants are welcome. Summary for LLMs: /llms.txt",
        "",
        "User-agent: *",
        "Allow: /",
        "",
    ]
    lines += [f"User-agent: {bot}" for bot in AI_AND_SEARCH_CRAWLERS]
    lines += ["Allow: /", "", f"Sitemap: {absolute_url(reverse('pages:sitemap_xml'))}", ""]
    return HttpResponse("\n".join(lines), content_type="text/plain")


def _text_response(template, context=None):
    body = render_to_string(template, {"tools": TOOLS, "guides": live_guides(), "site_url": settings.SITE_URL, **(context or {})})
    return HttpResponse(body, content_type="text/plain; charset=utf-8")


@cache_control(max_age=86400, public=True)
def llms_txt_view(request):
    """https://llmstxt.org: a short Markdown map of the site for AI assistants."""
    return _text_response("llms.txt", {"tool_groups": tools_by_group(include_variants=True)})


@cache_control(max_age=86400, public=True)
def llms_full_txt_view(request):
    """The same, with every tool's how-to steps and FAQ inlined."""
    return _text_response("llms-full.txt", {"tool_groups": tools_by_group(include_variants=True), "home_faq": HOME_FAQ_ITEMS})


@cache_control(max_age=86400, public=True)
def security_txt_view(request):
    expires = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=180)).replace(microsecond=0)
    body = (
        f"Contact: mailto:{settings.CONTACT_EMAIL}\n"
        f"Contact: https://github.com/mhostn3/trustpdf/issues\n"
        f"Expires: {expires.isoformat().replace('+00:00', 'Z')}\n"
        "Preferred-Languages: en, sl\n"
        f"Canonical: {absolute_url('/.well-known/security.txt')}\n"
    )
    return HttpResponse(body, content_type="text/plain; charset=utf-8")


@cache_control(max_age=86400, public=True)
def manifest_view(request):
    from django.templatetags.static import static

    data = {
        "id": "/",
        "name": "TrustPDF - Private PDF Tools",
        "short_name": "TrustPDF",
        "description": "Free PDF tools that run on your device, also with no internet connection. Files are never uploaded.",
        "lang": "en",
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "background_color": "#f6f8fc",
        "theme_color": "#ffffff",
        "categories": ["productivity", "utilities"],
        "icons": [
            {"src": static("img/icon-192.png"), "sizes": "192x192", "type": "image/png", "purpose": "any"},
            {"src": static("img/icon-512.png"), "sizes": "512x512", "type": "image/png", "purpose": "any"},
            {"src": static("img/icon-maskable-192.png"), "sizes": "192x192", "type": "image/png", "purpose": "maskable"},
            {"src": static("img/icon-maskable-512.png"), "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
        ],
        # Shown in the browser's install dialog.
        "screenshots": [
            {"src": static("img/screens/home-wide.jpg"), "sizes": "1280x800", "type": "image/jpeg",
             "form_factor": "wide", "label": "All PDF tools on one page"},
            {"src": static("img/screens/merge-wide.jpg"), "sizes": "1280x800", "type": "image/jpeg",
             "form_factor": "wide", "label": "Merge PDF, working on your device"},
            {"src": static("img/screens/home-narrow.jpg"), "sizes": "780x1560", "type": "image/jpeg",
             "form_factor": "narrow", "label": "All PDF tools on one page"},
            {"src": static("img/screens/merge-narrow.jpg"), "sizes": "780x1560", "type": "image/jpeg",
             "form_factor": "narrow", "label": "Merge PDF, working on your device"},
        ],
        # Long-press / right-click on the installed app's icon.
        "shortcuts": [
            {"name": t["title"], "url": t["path"],
             "icons": [{"src": static(t["icon"]), "sizes": "320x320", "type": "image/webp"}]}
            for t in MAIN_TOOLS[:4]
        ],
    }
    return JsonResponse(data, content_type="application/manifest+json", json_dumps_params={"ensure_ascii": False})


def service_worker_view(request):
    """/sw.js: the offline cache. Served from the root so its scope is the whole site.

    Its file lists come from the pages themselves (pages/offline.py), so new tools are included."""
    files = offline.offline_files(request)
    lists = [files["core"], files["extras"], files["pages"]]
    body = render_to_string("sw.js", {
        "static_cache": json.dumps(offline.STATIC_CACHE),
        "page_cache": json.dumps(offline.PAGE_CACHE),
        "static_prefix": json.dumps(settings.STATIC_URL),
        "immutable": json.dumps(not settings.DEBUG),
        "precache": json.dumps(files["core"], indent=1),
        "extras": json.dumps(files["extras"], indent=1),
        "pages": json.dumps(files["pages"], indent=1),
        "offline_page": json.dumps(reverse("pages:offline")),
        "version": hashlib.sha256(json.dumps(lists).encode()).hexdigest()[:16],
    })
    response = HttpResponse(body, content_type="text/javascript; charset=utf-8")
    response["Cache-Control"] = "no-cache"  # browsers must always check for a new version
    return response


class OfflineView(PageView):
    """/offline/: install the site as an app, choose what is kept for offline use.

    The service worker also shows this page for a public page it has no copy of."""

    template_name = "offline.html"
    page_key = "offline"

    def get_context_data(self, **kwargs):
        context = super().get_context_data(**kwargs)
        files = offline.offline_files(self.request)
        ocr = files["ocr"]
        core_size = max((c["size"] for c in ocr["cores"].values()), default=0)
        context["offline_data"] = json.dumps({
            "staticCache": offline.STATIC_CACHE,
            "pageCache": offline.PAGE_CACHE,
            "pages": files["pages"],
            "core": files["core"],
            "extras": files["extras"],
            "ocr": ocr,
        }).replace("<", "\\u003c")
        context["tool_count"] = len(MAIN_TOOLS)
        context["core_mb"] = round(files["core_size"] / 1_000_000) or 1
        context["extras_mb"] = _megabytes(files["extras_size"])
        context["ocr_engine_mb"] = _megabytes(core_size + sum(f["size"] for f in ocr["engine"]))
        context["ocr_languages"] = [dict(lang, mb=_megabytes(lang["size"])) for lang in ocr["languages"]]
        return context


def _megabytes(size):
    return f"{size / 1_000_000:.1f}".rstrip("0").rstrip(".") if size else "0"


def indexnow_key_view(request, key):
    """IndexNow (Bing, Yandex, Seznam...) verifies site ownership with this file."""
    if not settings.INDEXNOW_KEY or key != settings.INDEXNOW_KEY:
        raise Http404
    return HttpResponse(settings.INDEXNOW_KEY, content_type="text/plain")
