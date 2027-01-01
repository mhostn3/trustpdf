import datetime
import json
import re
import warnings
from pathlib import Path
from unittest import mock

from django.conf import settings
from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import reverse
from django.utils.html import escape

from .tools import TOOLS, STATIC_PAGES


@override_settings(
    SECURE_SSL_REDIRECT=False,
    # Tests must not depend on `collectstatic` having been run.
    STORAGES={"staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"}},
)
class PageTests(SimpleTestCase):
    """Every public page renders, and the SEO tags point to pages that exist."""

    databases = {"default"}  # guide release dates set in the admin

    def test_public_pages_set_no_cookies(self):
        for path in ["/", reverse("pages:merge_pdf"), reverse("pages:privacy")]:
            with self.subTest(path=path):
                self.assertEqual(dict(self.client.get(path).cookies), {})

    def test_static_pages_render(self):
        for name in ["index", "about", "privacy", "cookies", "terms", "privacy_tools"]:
            with self.subTest(page=name):
                response = self.client.get(reverse(f"pages:{name}"))
                self.assertEqual(response.status_code, 200)

    def test_tool_pages_render_with_seo_title(self):
        for tool in TOOLS:
            with self.subTest(tool=tool["name"]):
                response = self.client.get(reverse(f"pages:{tool['name']}"))
                self.assertEqual(response.status_code, 200)
                html = response.content.decode()
                self.assertIn(f"<title>{escape(tool['seo_title'])}</title>", html)
                self.assertRegex(html, rf'js/tools/{tool["script"]}(\.[0-9a-f]+)?\.js')

    def test_next_tools_after_a_save(self):
        """The result panel suggests tools that fit the saved file; none where the result is not a PDF."""
        html = self.client.get(reverse("pages:merge_pdf")).content.decode()
        self.assertIn('data-tp-event="Next: Compress PDF (Merge PDF)"', html)
        self.assertIn(f'href="{reverse("pages:remove_pdf_metadata")}"', html)
        for name in ["pdf_to_word", "protect_pdf", "pdf_to_png"]:
            with self.subTest(tool=name):
                self.assertNotIn("next-tools", self.client.get(reverse(f"pages:{name}")).content.decode())
        for tool in TOOLS:
            self.assertNotIn(tool["script"], [t["name"] for t in tool["next_tools"]])

    def test_canonical_urls_resolve(self):
        pages = [reverse(f"pages:{t['name']}") for t in TOOLS] + [reverse("pages:about")]
        for path in pages:
            with self.subTest(path=path):
                html = self.client.get(path).content.decode()
                canonical = re.search(r'<link rel="canonical" href="([^"]+)">', html).group(1)
                self.assertTrue(canonical.startswith(settings.SITE_URL))
                local_path = canonical[len(settings.SITE_URL):]
                self.assertEqual(self.client.get(local_path).status_code, 200, canonical)
                og_url = re.search(r'<meta property="og:url" content="([^"]+)">', html).group(1)
                self.assertEqual(og_url, canonical)

    def test_tool_paths_match_urlconf(self):
        for tool in TOOLS:
            self.assertEqual(reverse(f"pages:{tool['name']}"), tool["path"])

    def test_static_page_titles(self):
        html = self.client.get(reverse("pages:index")).content.decode()
        self.assertIn(f"<title>{STATIC_PAGES['index']['seo_title']}</title>", html)

    def test_old_urls_redirect_permanently(self):
        for old, new in [("/merge/", "pages:merge_pdf"), ("/split/", "pages:split_pdf")]:
            response = self.client.get(old)
            self.assertEqual(response.status_code, 301)
            self.assertEqual(response["Location"], reverse(new))

    def test_sitemap_lists_every_page(self):
        response = self.client.get("/sitemap.xml")
        self.assertEqual(response.status_code, 200)
        xml = response.content.decode()
        for tool in TOOLS:
            self.assertIn(f"{settings.SITE_URL}{tool['path']}", xml)
        self.assertIn(f"{settings.SITE_URL}/terms/", xml)
        # Real dates only: the tool's "updated", never the day of the request.
        merge = next(t for t in TOOLS if t["name"] == "merge_pdf")
        self.assertIn(f"{merge['path']}</loc>\n    <lastmod>{merge['updated'].isoformat()}</lastmod>", xml)
        self.assertNotIn("/terms/</loc>\n    <lastmod>", xml)

    def test_titles_and_descriptions_fit_search_results(self):
        """Unique, and short enough that Google does not cut them off."""
        from .guides import GUIDES, GUIDES_PAGE
        pages = [*TOOLS, *GUIDES, GUIDES_PAGE, *STATIC_PAGES.values()]
        for key, limit in (("seo_title", 65), ("meta_description", 160)):
            texts = [page[key] for page in pages]
            self.assertEqual(len(texts), len(set(texts)), key)
            for text in texts:
                with self.subTest(text=text):
                    self.assertLessEqual(len(text), limit)

    def test_every_tool_is_linked_from_related_tools(self):
        linked = {name for tool in TOOLS for name in tool["related"]}
        self.assertEqual({tool["name"] for tool in TOOLS} - linked, set())

    def test_robots(self):
        response = self.client.get("/robots.txt")
        self.assertEqual(response["Content-Type"], "text/plain")
        self.assertIn(f"Sitemap: {settings.SITE_URL}/sitemap.xml", response.content.decode())

    def test_404_page(self):
        response = self.client.get("/does-not-exist/")
        self.assertEqual(response.status_code, 404)
        self.assertIn("Page not found", response.content.decode())

    def test_static_files_carry_the_same_policy(self):
        """A web worker takes its policy from its own script's response, not from the
        page, so WhiteNoise must send the site's policy with the static files."""
        from whitenoise.middleware import WhiteNoiseMiddleware

        self.assertIn("whitenoise.middleware.WhiteNoiseMiddleware", settings.MIDDLEWARE)
        headers = {}
        settings.WHITENOISE_ADD_HEADERS_FUNCTION(headers, "/x/js/trustpdf-worker.js", "/static/js/trustpdf-worker.js")
        self.assertEqual(headers["Content-Security-Policy"], self.client.get("/")["Content-Security-Policy"])
        self.assertIn("connect-src 'self'", headers["Content-Security-Policy"])
        # ... and WhiteNoise is really given that function.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")  # "No directory at STATIC_ROOT" before the first collectstatic
            whitenoise = WhiteNoiseMiddleware(lambda request: None)
        self.assertIs(whitenoise.add_headers_function, settings.WHITENOISE_ADD_HEADERS_FUNCTION)

    def test_security_headers(self):
        response = self.client.get(reverse("pages:index"))
        csp = response["Content-Security-Policy"]
        self.assertIn("default-src 'self'", csp)
        self.assertIn("connect-src 'self';", csp)  # scripts may talk to this site only
        self.assertNotIn("http", csp)  # no third-party origin anywhere
        self.assertNotIn("unsafe-inline", csp)  # no inline scripts and no inline styles
        self.assertIn("worker-src 'self';", csp)  # workers only from the site's own files, not from blobs
        self.assertIn("camera=()", response["Permissions-Policy"])
        self.assertEqual(response["X-Frame-Options"], "DENY")
        self.assertEqual(response["X-Content-Type-Options"], "nosniff")

    def test_pages_may_not_be_rewritten_on_the_way(self):
        """Cloudflare would inject scripts from /cdn-cgi/ on this domain (allowed by 'self') into HTML
        that lacks no-transform: email obfuscation, Rocket Loader, its analytics beacon."""
        for name in ("index", "merge_pdf", "privacy", "offline"):
            self.assertIn("no-transform", self.client.get(reverse(f"pages:{name}"))["Cache-Control"], name)
        self.assertIn("no-transform", self.client.get("/analytics/ignore/")["Cache-Control"])
        csp = self.client.get("/")["Content-Security-Policy"]
        self.assertNotIn("cloudflare", csp.lower())
        self.assertNotIn("cdn-cgi", csp)

    def test_no_inline_scripts_or_handlers(self):
        """Inline JS would be blocked by the CSP, so none may exist."""
        for tool in TOOLS:
            html = self.client.get(reverse(f"pages:{tool['name']}")).content.decode()
            self.assertNotRegex(html, r'<script(?![^>]*\ssrc=)(?![^>]*type="application/ld\+json")[^>]*>', tool["name"])
            self.assertNotRegex(html, r"\son(click|change|load)=", tool["name"])

    def test_no_inline_styles(self):
        """Inline CSS would be blocked by the CSP too."""
        paths = [reverse(f"pages:{t['name']}") for t in TOOLS]
        paths += [reverse(f"pages:{n}") for n in ("index", "about", "privacy", "cookies", "terms", "privacy_tools")]
        paths.append("/analytics/ignore/")
        for path in paths:
            html = self.client.get(path).content.decode()
            self.assertNotRegex(html, r"<style|\sstyle=", path)

    def test_policies_are_honest_about_cloudflare(self):
        """Visits pass through Cloudflare, so no page may say that no third party sees them."""
        paths = [reverse(f"pages:{n}") for n in ("index", "about", "privacy", "cookies", "terms", "privacy_tools", "offline")]
        for path in paths:
            text = re.sub(r"\s+", " ", self.client.get(path).content.decode()).lower()
            for claim in ("no third-party connections", "no third-party cdn", "content delivery network",
                          "hosted on our own server", "third party sees your visit"):
                self.assertNotIn(claim, text, path)
        privacy = self.client.get(reverse("pages:privacy")).content.decode()
        self.assertIn('id="cloudflare"', privacy)
        self.assertIn("https://www.cloudflare.com/privacypolicy/", privacy)
        self.assertIn("neither we nor Cloudflare can see them", re.sub(r"\s+", " ", privacy))

    def test_no_third_party_assets(self):
        html = self.client.get(reverse("pages:merge_pdf")).content.decode()
        self.assertIn("js/trustpdf-analytics", html)  # first-party statistics script
        for match in re.findall(r'(?:src|href)="(https?://[^"]+)"', html):
            self.assertFalse(re.search(r"\.(css|js|woff2?)(\?|$)", match), match)


def json_ld(html):
    match = re.search(r'<script type="application/ld\+json">(.*?)</script>', html, re.S)
    assert match, "no JSON-LD block"
    return json.loads(match.group(1))


@override_settings(
    SECURE_SSL_REDIRECT=False,
    STORAGES={"staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"}},
)
class SeoTests(SimpleTestCase):
    """Structured data, crawler files and per-tool content."""

    databases = {"default"}  # guide release dates set in the admin

    def test_every_tool_has_assets_and_content(self):
        static = Path(settings.BASE_DIR) / "static"
        for tool in TOOLS:
            with self.subTest(tool=tool["name"]):
                for key in ("icon", "og_image"):
                    self.assertTrue((static / tool[key]).is_file(), tool[key])
                self.assertTrue((static / "js" / "tools" / f"{tool['script']}.js").is_file())
                self.assertGreaterEqual(len(tool["steps"]), 3)
                self.assertGreaterEqual(len(tool["faq"]), 3)
                self.assertLessEqual(len(tool["seo_title"]), 70, "title gets cut off in results")
                self.assertLessEqual(len(tool["meta_description"]), 200)
                self.assertNotIn("&", tool["seo_title"])

    def test_tool_json_ld_matches_visible_content(self):
        for tool in TOOLS:
            with self.subTest(tool=tool["name"]):
                html = self.client.get(tool["path"]).content.decode()
                graph = {node["@type"]: node for node in json_ld(html)["@graph"]}
                for kind in ("WebPage", "WebApplication", "HowTo", "FAQPage", "BreadcrumbList", "Organization", "WebSite"):
                    self.assertIn(kind, graph)
                self.assertEqual(graph["WebApplication"]["offers"]["price"], "0")
                self.assertEqual(len(graph["HowTo"]["step"]), len(tool["steps"]))
                # Every FAQ question in the structured data is also on the page.
                for question in graph["FAQPage"]["mainEntity"]:
                    self.assertIn(f"<summary>{escape(question['name'])}</summary>", html)
                self.assertIn(escape(tool["how_to_title"]), html)

    def test_home_json_ld_and_faq(self):
        html = self.client.get("/").content.decode()
        types = {node["@type"] for node in json_ld(html)["@graph"]}
        self.assertTrue({"WebSite", "Organization", "ItemList", "FAQPage"} <= types)
        for tool in TOOLS:
            self.assertIn(f'href="{tool["path"]}"', html)

    def test_json_ld_cannot_break_out_of_script(self):
        from .seo import render
        out = str(render([{"name": "</script><script>alert(1)</script>"}]))
        self.assertNotIn("</script>", out)
        self.assertEqual(json.loads(out)["@graph"][0]["name"], "</script><script>alert(1)</script>")

    def test_robots_allows_ai_crawlers(self):
        body = self.client.get("/robots.txt").content.decode()
        for bot in ("GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot", "Google-Extended", "Bingbot"):
            self.assertIn(f"User-agent: {bot}", body)
        self.assertNotRegex(body, r"Disallow: /\S")

    def test_llms_txt(self):
        for path in ("/llms.txt", "/llms-full.txt"):
            with self.subTest(path=path):
                response = self.client.get(path)
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response["Content-Type"].startswith("text/plain"))
                body = response.content.decode()
                self.assertTrue(body.startswith("# TrustPDF"))
                self.assertNotIn("&#x27;", body)
                for tool in TOOLS:
                    self.assertIn(f"{settings.SITE_URL}{tool['path']}", body)
        self.assertIn(TOOLS[0]["faq"][1][0], self.client.get("/llms-full.txt").content.decode())

    def test_manifest_and_security_txt(self):
        manifest = json.loads(self.client.get("/manifest.webmanifest").content)
        self.assertEqual(manifest["short_name"], "TrustPDF")
        body = self.client.get("/.well-known/security.txt").content.decode()
        self.assertIn(f"Contact: mailto:{settings.CONTACT_EMAIL}", body)
        self.assertIn("Expires: ", body)

    def test_service_worker_lists_every_page_and_tool_script(self):
        response = self.client.get("/sw.js")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response["Content-Type"].startswith("text/javascript"))
        self.assertEqual(response["Cache-Control"], "no-cache")
        body = response.content.decode()
        static = Path(settings.BASE_DIR) / "static"
        for path in re.findall(r'"/static/([^"]+)"', body):
            self.assertTrue((static / path).is_file(), path)
        for tool in TOOLS:
            self.assertIn(f'"{tool["path"]}"', body)
            self.assertIn(f'js/tools/{tool["script"]}.js"', body)
        self.assertNotIn(settings.ADMIN_PATH, body)  # the staff path is never mentioned
        self.assertIn('data-sw="/sw.js"', self.client.get("/").content.decode())

    def test_service_worker_list_is_generated_from_the_pages(self):
        body = self.client.get("/sw.js").content.decode()
        precache = body[body.index("const PRECACHE"):body.index("const EXTRAS")]
        extras = body[body.index("const EXTRAS"):body.index("const PAGES")]
        # Files a page only names in a data attribute or a stylesheet are found too.
        self.assertIn("js/pdf.worker.min.js", precache)
        self.assertIn("fonts/bootstrap-icons.woff2", precache)
        self.assertNotIn(".woff\"", precache)
        # Larger on-demand libraries are a separate group; the OCR pack is never stored unasked.
        self.assertIn("vendor/qpdf-0.3.1/qpdf.wasm", extras)
        self.assertIn("NotoSans-Regular.ttf", extras)
        self.assertNotIn("vendor/", precache)
        self.assertNotIn("tesseract", body)
        self.assertNotIn("tessdata", body)
        # Staff pages and the statistics endpoint are not part of the offline copy.
        self.assertNotIn("plotly", body)
        self.assertNotIn("analytics-dashboard", body)
        self.assertNotIn("/analytics/", body)
        self.assertIn('"/offline/"', body)
        self.assertIn('"/guides/"', body)

    def test_new_tool_files_are_picked_up_without_a_list(self):
        from pages import offline
        offline._cache.clear()
        html = '<script src="/static/js/tools/brand_new_tool.js" data-lib="/static/vendor/newlib-1.0/newlib.wasm"></script>'
        with mock.patch.object(offline, "_render", return_value=html):
            body = self.client.get("/sw.js").content.decode()
        offline._cache.clear()
        self.assertIn("/static/js/tools/brand_new_tool.js", body[body.index("const PRECACHE"):body.index("const EXTRAS")])
        self.assertIn("/static/vendor/newlib-1.0/newlib.wasm", body[body.index("const EXTRAS"):body.index("const PAGES")])

    def test_offline_page_and_install_manifest(self):
        response = self.client.get("/offline/")
        self.assertEqual(response.status_code, 200)
        html = response.content.decode()
        data = json.loads(re.search(r'id="offlineData">(.*?)</script>', html, re.S).group(1))
        static = Path(settings.BASE_DIR) / "static"
        ocr = data["ocr"]
        self.assertEqual(set(ocr["cores"]), {"simd", "plain"})
        self.assertIn("eng", [lang["code"] for lang in ocr["languages"]])
        urls = data["core"] + data["extras"] + [f["url"] for f in ocr["engine"] + ocr["languages"] + list(ocr["cores"].values())]
        for url in urls:
            self.assertTrue((static / url[len("/static/"):]).is_file(), url)
        for lang in ocr["languages"]:
            self.assertIn(f'id="ocrLang-{lang["code"]}"', html)
        self.assertIn("/offline/", self.client.get("/sitemap.xml").content.decode())

        manifest = json.loads(self.client.get("/manifest.webmanifest").content)
        self.assertEqual(manifest["display"], "standalone")
        self.assertIn("maskable", [icon["purpose"] for icon in manifest["icons"]])
        images = manifest["icons"] + manifest["screenshots"] + [i for s in manifest["shortcuts"] for i in s["icons"]]
        for image in images:
            self.assertTrue((static / image["src"][len("/static/"):]).is_file(), image["src"])

    def test_pdfjs_data_files_are_served_and_match_its_version(self):
        """Without its decoders and character maps PDF.js leaves scans (JBIG2), JPEG 2000 pictures
        and some Asian text out of the page and only says so in the console."""
        static = Path(settings.BASE_DIR) / "static"
        version = re.search(r'pdfjsVersion = ([\d.]+)', (static / "js/pdf.min.js").read_text(encoding="utf-8")).group(1)
        html = self.client.get(reverse("pages:redact_pdf")).content.decode()
        for name, needed in [("wasm", "jbig2.wasm"), ("wasm", "openjpeg.wasm"), ("wasm", "qcms_bg.wasm"), ("cmaps", "UniJIS-UTF16-H.bcmap"),
                             ("fonts", "FoxitSymbol.pfb"), ("icc", "CGATS001Compat-v2-micro.icc")]:
            url = re.search(f'data-pdfjs-{name}="/static/([^"]+/)"', html).group(1)
            self.assertIn(f"pdfjs-{version}/", url)
            self.assertTrue((static / url / needed).is_file(), url + needed)
        # The picture decoders are part of the offline copy.
        body = self.client.get("/sw.js").content.decode()
        precache = body[body.index("const PRECACHE"):body.index("const EXTRAS")]
        for needed in ("jbig2.wasm", "openjpeg.wasm", "qcms_bg.wasm"):
            self.assertIn(f"/{needed}\"", precache)

    def test_tool_pages_load_only_the_libraries_they_use(self):
        merge = self.client.get(reverse("pages:merge_pdf")).content.decode()
        self.assertNotIn('<script src="/static/js/pdf-lib.min.js"', merge)  # runs in the worker
        self.assertIn("js/Sortable.min.js", merge)
        text = self.client.get(reverse("pages:pdf_to_text")).content.decode()
        self.assertNotIn('<script src="/static/js/pdf-lib.min.js"', text)
        self.assertNotIn("Sortable", text)
        self.assertIn('<script src="/static/js/pdf-lib.min.js"', self.client.get(reverse("pages:rotate_pdf_pages")).content.decode())

    def test_indexnow_key(self):
        self.assertEqual(self.client.get("/0123456789abcdef.txt").status_code, 404)
        with self.settings(INDEXNOW_KEY="0123456789abcdef"):
            response = self.client.get("/0123456789abcdef.txt")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.content.decode(), "0123456789abcdef")

    def test_verification_meta_tags(self):
        html = self.client.get("/").content.decode()
        self.assertNotIn("google-site-verification", html)
        with self.settings(GOOGLE_SITE_VERIFICATION="g-abc", BING_SITE_VERIFICATION="b-xyz"):
            html = self.client.get("/").content.decode()
            self.assertIn('<meta name="google-site-verification" content="g-abc">', html)
            self.assertIn('<meta name="msvalidate.01" content="b-xyz">', html)

    def test_alternative_urls_redirect(self):
        for old, new in [("/tools/pdf-to-image/", "/tools/pdf-to-jpg/"), ("/compress/", "/tools/compress-pdf/"), ("/tools/", "/")]:
            response = self.client.get(old)
            self.assertEqual((response.status_code, response["Location"]), (301, new))

    def test_old_root_tool_urls_redirect(self):
        for slug in ["merge-pdf", "split-pdf", "rotate-pdf-pages", "remove-pdf-pages", "reorder-pdf-pages",
                     "images-to-pdf", "pdf-metadata-viewer", "pdf-metadata-editor"]:
            response = self.client.get(f"/{slug}/")
            self.assertEqual((response.status_code, response["Location"]), (301, f"/tools/{slug}/"))

    def test_remove_metadata_tool(self):
        """The one-click cleaner is on the home page and shares its code with the editor and Images to PDF."""
        self.assertIn('href="/tools/remove-pdf-metadata/"', self.client.get("/").content.decode())
        for path in ["/tools/remove-pdf-metadata/", "/tools/pdf-metadata-editor/", "/tools/images-to-pdf/", "/tools/jpg-to-pdf/"]:
            html = self.client.get(path).content.decode()
            self.assertIn("js/trustpdf-metadata.js", html, path)
            self.assertLess(html.index("js/trustpdf-core.js"), html.index("js/trustpdf-metadata.js"), path)
        self.assertNotIn("js/trustpdf-metadata.js", self.client.get("/tools/merge-pdf/").content.decode())
        self.assertIn("js/trustpdf-metadata.js", self.client.get("/sw.js").content.decode())
        self.assertIn('href="/tools/remove-pdf-metadata/"', self.client.get("/tools/pdf-metadata-viewer/").content.decode())

    def test_variant_pages_are_own_landing_pages(self):
        """JPG to PDF etc. are real pages (not redirects) that run the main tool's script."""
        variants = [t for t in TOOLS if t.get("variant_of")]
        self.assertTrue(variants)
        home = self.client.get("/").content.decode()
        for tool in variants:
            with self.subTest(tool=tool["name"]):
                response = self.client.get(tool["path"])
                self.assertEqual(response.status_code, 200)
                html = response.content.decode()
                self.assertRegex(html, r"<h1>[^<]+</h1>")
                self.assertRegex(html, rf'js/tools/{tool["variant_of"]}(\.[0-9a-f]+)?\.js')
                self.assertNotIn(f'href="{tool["path"]}" class="tool-card"', home)
        png = self.client.get("/tools/pdf-to-png/").content.decode()
        self.assertIn('<option value="png" selected>', png)

    def test_sitemap_has_images(self):
        xml = self.client.get("/sitemap.xml").content.decode()
        self.assertIn("<image:loc>", xml)


@override_settings(
    SECURE_SSL_REDIRECT=False,
    STORAGES={"staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"}},
)
@mock.patch("pages.guides.today", new=lambda: datetime.date(2100, 1, 1))  # every guide is live
class GuideTests(SimpleTestCase):
    """The how-to guides: pages, SEO tags, structured data and links to tools."""

    databases = {"default"}  # release dates set in the admin

    def test_guide_pages_render_with_seo(self):
        from .guides import GUIDES
        self.assertGreaterEqual(len(GUIDES), 5)
        for guide in GUIDES:
            with self.subTest(guide=guide["slug"]):
                self.assertEqual(reverse(guide["url_name"]), guide["path"])
                response = self.client.get(guide["path"])
                self.assertEqual(response.status_code, 200)
                html = response.content.decode()
                self.assertIn(f"<title>{escape(guide['seo_title'])}</title>", html)
                self.assertIn(f"<h1>{escape(guide['title'])}</h1>", html)
                self.assertIn(f'<link rel="canonical" href="{settings.SITE_URL}{guide["path"]}">', html)
                self.assertIn('<meta property="og:type" content="article">', html)
                self.assertLessEqual(len(guide["seo_title"]), 70)
                self.assertLessEqual(len(guide["meta_description"]), 200)
                self.assertNotIn("&", guide["seo_title"])
                # The article links to the tool it is about.
                self.assertIn(f'href="{guide["main_tool"]["path"]}"', html)
                self.assertNotRegex(html, r"<style|\sstyle=")
                self.assertNotRegex(html, r'<script(?![^>]*\ssrc=)(?![^>]*type="application/ld\+json")[^>]*>')

    def test_guide_json_ld_matches_visible_content(self):
        from .guides import GUIDES
        for guide in GUIDES:
            with self.subTest(guide=guide["slug"]):
                html = self.client.get(guide["path"]).content.decode()
                graph = {node["@type"]: node for node in json_ld(html)["@graph"]}
                for kind in ("WebPage", "Article", "BreadcrumbList", "Organization", "WebSite", "Person"):
                    self.assertIn(kind, graph)
                self.assertEqual(graph["Article"]["headline"], guide["title"])
                self.assertEqual(len(graph["BreadcrumbList"]["itemListElement"]), 3)
                if guide["faq"]:
                    for question in graph["FAQPage"]["mainEntity"]:
                        self.assertIn(f"<summary>{escape(question['name'])}</summary>", html)

    def test_guide_links_resolve(self):
        """Every internal link in every guide points to a page that exists."""
        from .guides import GUIDES
        for guide in GUIDES:
            html = self.client.get(guide["path"]).content.decode()
            for href in set(re.findall(r'href="(/[^"#]*)', html)):
                if href.startswith("/static/"):
                    continue
                with self.subTest(guide=guide["slug"], href=href):
                    self.assertEqual(self.client.get(href).status_code, 200, href)

    def test_guides_index_sitemap_and_llms(self):
        from .guides import GUIDES
        html = self.client.get("/guides/").content.decode()
        self.assertIn("CollectionPage", html)
        xml = self.client.get("/sitemap.xml").content.decode()
        llms = self.client.get("/llms.txt").content.decode()
        home = self.client.get("/").content.decode()
        self.assertIn(f"{settings.SITE_URL}/guides/</loc>", xml)
        for guide in GUIDES:
            self.assertIn(f'href="{guide["path"]}"', html)
            self.assertIn(f'href="{guide["path"]}"', home)
            self.assertIn(f"{settings.SITE_URL}{guide['path']}</loc>", xml)
            self.assertIn(f"{settings.SITE_URL}{guide['path']}", llms)

    def test_unpublished_guides_are_hidden(self):
        """A guide is a 404 and missing from every list until its published date."""
        from .guides import GUIDES
        later = max(GUIDES, key=lambda g: g["published"])
        earlier = [g for g in GUIDES if g["published"] < later["published"]]
        self.assertTrue(earlier)
        before = later["published"] - datetime.timedelta(days=1)
        tool_path = later["main_tool"]["path"]
        with mock.patch("pages.guides.today", new=lambda: before):
            self.assertEqual(self.client.get(later["path"]).status_code, 404)
            for url in ("/", "/guides/", "/sitemap.xml", "/llms.txt", "/llms-full.txt", tool_path, earlier[0]["path"]):
                with self.subTest(url=url):
                    self.assertNotIn(later["path"], self.client.get(url).content.decode())
        with mock.patch("pages.guides.today", new=lambda: later["published"]):
            self.assertEqual(self.client.get(later["path"]).status_code, 200)
            self.assertIn(f'href="{later["path"]}"', self.client.get("/guides/").content.decode())
            self.assertIn(f'href="{later["path"]}"', self.client.get(tool_path).content.decode())

    def test_guide_link_waits_for_its_target(self):
        from django.template import Context, Template
        from .guides import GUIDES
        target = max(GUIDES, key=lambda g: g["published"])
        tpl = Template("{% load guide_links %}{% guide_link '" + target["slug"] + "' 'Read this' %}")
        with mock.patch("pages.guides.today", new=lambda: target["published"] - datetime.timedelta(days=1)):
            self.assertEqual(tpl.render(Context()), "Read this")
        with mock.patch("pages.guides.today", new=lambda: target["published"]):
            self.assertEqual(tpl.render(Context()), f'<a href="{target["path"]}">Read this</a>')

    def test_tool_pages_link_to_their_guides(self):
        html = self.client.get(reverse("pages:redact_pdf")).content.decode()
        self.assertIn('href="/guides/redact-pdf-without-uploading/"', html)
        self.assertIn('href="/guides/"', html)  # main navigation

    def test_compare_pdf_has_two_file_boxes(self):
        html = self.client.get("/tools/compare-pdf/").content.decode()
        for needle in ('id="fileInput"', 'id="fileInputB"', 'id="dropZoneB"', "js/tools/compare_pdf.js", "js/pdf.min.js"):
            self.assertIn(needle, html)
        self.assertNotIn('<script src="/static/js/pdf-lib.min.js"', html)  # reads text with PDF.js only
        self.assertIn("/tools/compare-pdf/", self.client.get("/").content.decode())

    def test_flatten_variant_is_preset(self):
        html = self.client.get("/tools/flatten-pdf/").content.decode()
        self.assertIn('id="flattenForm" checked', html)
        self.assertIn("Flatten PDF", html)
        self.assertNotIn('id="flattenForm" checked', self.client.get("/tools/fill-pdf-form/").content.decode())


@override_settings(
    SECURE_SSL_REDIRECT=False,
    STORAGES={"staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"}},
)
class GuideScheduleTests(TestCase):
    """Release dates changed in the admin override the dates in guides.py."""

    def setUp(self):
        from .guides import GUIDES
        self.guides = sorted(GUIDES, key=lambda g: g["published"])
        self.old, self.new = self.guides[0], self.guides[-1]

    def test_hold_and_publish_early(self):
        from .models import GuideSchedule
        GuideSchedule.objects.create(slug=self.old["slug"], publish_on=None)
        GuideSchedule.objects.create(slug=self.new["slug"], publish_on=datetime.date(2000, 1, 1))
        self.assertEqual(self.client.get(self.old["path"]).status_code, 404)
        self.assertNotIn(self.old["path"], self.client.get("/guides/").content.decode())
        html = self.client.get(self.new["path"]).content.decode()
        self.assertEqual(self.client.get(self.new["path"]).status_code, 200)
        article = next(n for n in json_ld(html)["@graph"] if n["@type"] == "Article")
        self.assertEqual(article["datePublished"], "2000-01-01")
        self.assertEqual(article["dateModified"], "2000-01-01")
        self.assertIn(f'href="{self.new["path"]}"', self.client.get("/guides/").content.decode())

    def test_admin_lists_every_guide_and_publishes_now(self):
        from django.contrib.auth import get_user_model
        from .guides import GUIDES, today
        from .models import GuideSchedule
        admin = get_user_model().objects.create_superuser("boss", "boss@example.com", "pw-123-long-enough")
        self.client.force_login(admin)
        url = reverse("admin:pages_guideschedule_changelist")
        html = self.client.get(url).content.decode()
        for guide in GUIDES:
            self.assertIn(escape(guide["title"]), html)
        self.assertEqual(GuideSchedule.objects.count(), len(GUIDES))
        row = GuideSchedule.objects.get(slug=self.new["slug"])
        self.client.post(url, {"action": "publish_now", "_selected_action": [row.pk]})
        row.refresh_from_db()
        self.assertEqual(row.publish_on, today())
