import csv as csvlib
import json
from datetime import timedelta
from unittest import mock

from django.contrib.auth.models import User
from django.urls import reverse
from django.test import TestCase, override_settings
from django.utils import timezone

from . import tracking
from .models import Event, VisitorSalt
from .templatetags.analytics_extras import dur

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"


TEST_SETTINGS = dict(
    SECURE_SSL_REDIRECT=False,
    STORAGES={"staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"}},
)


def fake_geo(ip):
    return ("SI", "Slovenia", "Ljubljana") if ip.startswith("193.") else ("", "", "")


@override_settings(**TEST_SETTINGS)
@mock.patch.object(tracking, "locate", side_effect=fake_geo)
class TrackingTests(TestCase):
    def get(self, path, ua=UA, ip="193.2.1.10", **extra):
        return self.client.get(path, HTTP_USER_AGENT=ua, REMOTE_ADDR=ip, **extra)

    def beacon(self, data, ua=UA, ip="193.2.1.10"):
        return self.client.post("/analytics/e/", json.dumps(data), content_type="text/plain",
                                HTTP_USER_AGENT=ua, REMOTE_ADDR=ip)

    def test_pageview_recorded_with_tool_location_and_device(self, _):
        self.assertEqual(self.get("/tools/merge-pdf/", HTTP_REFERER="https://www.google.com/search").status_code, 200)
        e = Event.objects.get()
        self.assertEqual((e.kind, e.tool, e.country, e.city, e.device, e.browser, e.os, e.referrer),
                         ("pageview", "Merge PDF", "SI", "Ljubljana", "desktop", "Chrome",
                          "Windows", "google.com"))
        self.assertEqual(len(e.visitor), 16)
        self.assertNotIn("193.2.1.10", json.dumps(list(Event.objects.values()), default=str))

    def test_returning_visitor_same_ip_and_browser(self, _):
        self.get("/")
        Event.objects.update(ts=timezone.now() - timedelta(hours=3))
        self.get("/about/")
        self.get("/", ip="193.2.1.11")
        a, b, c = Event.objects.order_by("id")
        self.assertEqual(a.visitor, b.visitor)        # same IP + browser = same visitor
        self.assertNotEqual(a.session, b.session)     # 3 h gap = new session
        self.assertNotEqual(a.visitor, c.visitor)     # other IP = other visitor

    def test_session_continues_within_30_minutes(self, _):
        self.get("/")
        self.get("/about/")
        self.assertEqual(Event.objects.values("session").distinct().count(), 1)

    def test_salt_rotates_per_quarter_and_old_salts_are_deleted(self, _):
        from datetime import date
        tracking._salt_cache.clear()
        s1 = tracking.visitor_salt(date(2026, 2, 10))
        self.assertEqual(tracking.visitor_salt(date(2026, 3, 31)), s1)
        s2 = tracking.visitor_salt(date(2026, 4, 1))
        self.assertNotEqual(s1, s2)
        self.assertEqual(list(VisitorSalt.objects.values_list("period", flat=True)), [date(2026, 4, 1)])
        tracking._salt_cache.clear()

    def test_bots_staff_and_excluded_paths_are_not_counted(self, _):
        self.get("/", ua="Mozilla/5.0 (compatible; Googlebot/2.1)")
        self.get("/robots.txt")
        self.get("/does-not-exist/")
        staff = User.objects.create_user("m", password="x", is_staff=True)
        self.client.force_login(staff)
        self.get("/")
        self.assertEqual(Event.objects.count(), 0)

    def test_redirects_and_404_are_not_counted(self, _):
        self.get("/merge/")              # permanent redirect to /tools/merge-pdf/
        self.get("/tools/no-such-tool/")
        self.assertEqual(Event.objects.count(), 0)

    def test_text_files_are_not_counted(self, _):
        for path in ("/llms.txt", "/llms-full.txt", "/manifest.webmanifest", "/sitemap.xml"):
            self.get(path)
        self.assertEqual(Event.objects.count(), 0)

    def test_page_includes_script_and_sets_no_cookie(self, _):
        r = self.get("/tools/merge-pdf/")
        self.assertContains(r, "js/trustpdf-analytics.js")
        self.assertEqual(dict(r.cookies), {})

    def test_browser_events(self, _):
        self.assertEqual(self.beacon({"k": "click", "n": " Merge   PDFs ", "p": "/tools/merge-pdf/"}).status_code, 204)
        self.beacon({"k": "input", "n": "Page size: A4", "p": "/tools/merge-pdf/"})
        self.beacon({"k": "engage", "v": 42, "p": "/tools/merge-pdf/"}, ua=PHONE)
        self.beacon({"k": "engage", "v": -1, "p": "/"})
        self.beacon({"k": "bogus", "n": "x", "p": "/"})
        self.beacon({"k": "click", "n": "x", "p": "/admin/"})
        rows = list(Event.objects.order_by("id").values_list("kind", "name", "tool", "value", "device"))
        self.assertEqual(rows, [
            ("click", "Merge PDFs", "Merge PDF", None, "desktop"),
            ("input", "Page size: A4", "Merge PDF", None, "desktop"),
            ("engage", "", "Merge PDF", 42.0, "mobile"),
        ])

    def test_malformed_beacons_are_refused_not_crashed(self, _):
        # A JSON list, a bare number, and a number too large for a float used to end in a 500.
        for body in ('[]', '5', '"x"', '{"k":"engage","v":1' + "0" * 400 + '}', 'not json'):
            r = self.client.post("/analytics/e/", body, content_type="text/plain", HTTP_USER_AGENT=UA, REMOTE_ADDR="193.2.1.10")
            self.assertEqual(r.status_code, 400, body[:30])
        self.assertEqual(Event.objects.count(), 0)

    def test_half_a_surrogate_pair_is_stored_not_logged_as_an_error(self, _):
        with self.assertNoLogs("analytics", level="ERROR"):
            r = self.client.post("/analytics/e/", '{"k":"click","p":"/\\udfff","n":"a\\ud800"}', content_type="text/plain",
                                 HTTP_USER_AGENT=UA, REMOTE_ADDR="193.2.1.10")
        self.assertEqual(r.status_code, 204)
        self.assertEqual(Event.objects.get().name, "a?")

    def test_malformed_headers_do_not_break_anything(self, _):
        # "http://[" is not a URL Python can split; any client can send it.
        r = self.client.post("/analytics/ignore/", {"set": "on"}, HTTP_USER_AGENT=UA, HTTP_ORIGIN="http://[")
        self.assertEqual(r.status_code, 400)
        self.assertNotIn("tp_ignore", r.cookies)
        with self.assertNoLogs("analytics", level="ERROR"):
            self.assertEqual(self.get("/", HTTP_REFERER="http://[::1").status_code, 200)
        self.assertEqual(Event.objects.get().referrer, "")  # the visit still counts

    def test_one_address_cannot_flood_by_changing_its_browser_name(self, _):
        from django.core.cache import cache
        cache.clear()
        with mock.patch.object(tracking, "MAX_EVENTS_PER_IP_PER_HOUR", 5):
            for i in range(8):  # a new User-Agent each time = a new "visitor" each time
                self.assertEqual(self.get("/", ua=f"{UA} Edition/{i}", ip="193.2.7.7").status_code, 200)
                self.beacon({"k": "view", "p": "/"}, ua=f"{UA} Edition/{i}", ip="193.2.7.7")
            self.assertEqual(Event.objects.count(), 5)
            self.get("/", ip="193.2.7.8")  # another address is not affected
            self.assertEqual(Event.objects.count(), 6)
        cache.clear()

    def test_ipv6_addresses_of_one_network_share_a_limit(self, _):
        from django.core.cache import cache
        cache.clear()
        with mock.patch.object(tracking, "MAX_EVENTS_PER_IP_PER_HOUR", 5):
            for i in range(8):
                self.get("/", ip=f"2001:db8:1:2::{i + 1:x}")
            self.assertEqual(Event.objects.count(), 5)
            self.get("/", ip="2001:db8:1:3::1")  # the neighbour's network
            self.assertEqual(Event.objects.count(), 6)
        cache.clear()

    def test_dashboard_survives_any_date(self, _):
        self.client.force_login(User.objects.create_user("m", password="x", is_staff=True))
        for query in ("end=0001-01-01", "end=0001-01-01&days=24h", "end=0001-01-01&days=365", "end=9999-12-31&format=csv"):
            self.assertEqual(self.client.get(reverse("analytics:dashboard") + "?" + query).status_code, 200, query)

    def test_dashboard_is_never_cached(self, _):
        self.client.force_login(User.objects.create_user("m", password="x", is_staff=True))
        for query in ("", "?format=csv"):
            r = self.client.get(reverse("analytics:dashboard") + query)
            self.assertEqual(r.status_code, 200)
            self.assertIn("no-store", r["Cache-Control"])
            self.assertIn("private", r["Cache-Control"])

    def test_ignore_cookie(self, _):
        # A link (GET) or a form on another site must not be able to switch it.
        r = self.client.get("/analytics/ignore/?set=on", HTTP_USER_AGENT=UA)
        self.assertNotIn("tp_ignore", r.cookies)
        r = self.client.post("/analytics/ignore/", {"set": "on"}, HTTP_USER_AGENT=UA, HTTP_ORIGIN="https://evil.example")
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/analytics/ignore/", {"set": "on"}, HTTP_USER_AGENT=UA, HTTP_ORIGIN="http://testserver")
        self.assertEqual(r.cookies["tp_ignore"].value, "1")
        self.get("/")
        self.beacon({"k": "view", "p": "/"})
        self.assertEqual(Event.objects.count(), 0)
        r = self.client.post("/analytics/ignore/", {"set": "off"}, HTTP_USER_AGENT=UA, HTTP_ORIGIN="http://testserver")
        self.get("/")
        self.assertEqual(Event.objects.count(), 1)

    def test_offline_precache_is_not_a_visit(self, _):
        self.get("/tools/merge-pdf/", HTTP_X_TRUSTPDF_PRECACHE="1")
        self.assertEqual(Event.objects.count(), 0)

    def test_building_the_offline_list_counts_no_visits(self, _):
        # /sw.js renders every public page to collect its files: none of that is a visit.
        from pages import offline
        offline._cache.clear()
        self.get("/sw.js")
        self.assertEqual(Event.objects.count(), 0)

    def test_global_privacy_control_is_honoured(self, _):
        self.client.get("/", HTTP_USER_AGENT=UA, HTTP_SEC_GPC="1")
        self.client.post("/analytics/e/", json.dumps({"k": "view", "p": "/"}), content_type="text/plain",
                         HTTP_USER_AGENT=UA, HTTP_SEC_GPC="1")
        self.assertEqual(Event.objects.count(), 0)

    def test_ping(self, _):
        self.assertEqual(self.beacon({"k": "view", "p": "/tools/merge-pdf/", "v": 5}).status_code, 204)
        e = Event.objects.get()
        self.assertEqual((e.kind, e.name, e.value, e.tool), ("ping", "", None, "Merge PDF"))

    def test_error_events_keep_only_fixed_categories(self, _):
        self.beacon({"k": "error", "n": "password", "p": "/tools/merge-pdf/"})
        self.beacon({"k": "error", "n": "bank-statement.pdf: not a PDF", "p": "/tools/merge-pdf/"})
        self.beacon({"k": "error", "p": "/tools/merge-pdf/"})
        rows = list(Event.objects.values_list("kind", "name", "tool"))
        self.assertEqual(rows, [("error", "password", "Merge PDF")])

    def test_launch_tag_from_ref_or_utm_source(self, _):
        self.get("/?ref=HN")
        self.get("/tools/merge-pdf/?utm_source=reddit-privacy&utm_medium=social")
        self.get("/?ref=<script>")
        self.get("/about/")
        self.assertEqual(list(Event.objects.order_by("id").values_list("campaign", flat=True)),
                         ["hn", "reddit-privacy", "", ""])

    @override_settings(ANALYTICS_ENABLED=False)
    def test_can_be_switched_off(self, _):
        self.get("/")
        self.beacon({"k": "click", "n": "x", "p": "/"})
        self.assertEqual(Event.objects.count(), 0)

    def test_dashboard_staff_only_and_renders(self, _):
        self.get("/")
        self.get("/tools/merge-pdf/")
        self.beacon({"k": "click", "n": "Merge PDFs", "p": "/tools/merge-pdf/"})
        self.beacon({"k": "engage", "v": 65, "p": "/tools/merge-pdf/"})
        self.get("/", ip="193.2.9.9")
        self.beacon({"k": "view", "p": "/"}, ip="193.2.9.9")
        self.get("/", ip="193.2.9.77")  # no script ran: a bot, left out by default
        self.assertEqual(self.client.get(reverse("analytics:dashboard")).status_code, 302)
        self.client.force_login(User.objects.create_user("m", password="x", is_staff=True))
        r = self.client.get(reverse("analytics:dashboard") + "?days=28")
        self.assertEqual(r.status_code, 200)
        self.assertContains(r, "Merge PDF")
        self.assertContains(r, "Merge PDFs")
        self.assertContains(r, "Ljubljana")
        self.assertContains(r, "Split PDF")  # tools nobody opened are listed too
        self.assertEqual(r.context["summary"]["visitors"], 2)
        self.assertEqual(r.context["summary"]["sessions"], 2)
        self.assertEqual(r.context["summary"]["returning"], 0)
        self.assertEqual(r.context["summary"]["new"], 2)
        self.assertEqual(r.context["filtered"], {"visitors": 1, "pageviews": 1})
        self.assertContains(r, "Setup check")
        self.assertContains(r, reverse("analytics:manifest"))
        self.assertNotContains(r, 'href="%s"' % reverse("pages:manifest"))
        m = json.loads(self.client.get(reverse("analytics:manifest")).content)
        self.assertEqual(m["start_url"], reverse("analytics:dashboard"))
        self.assertTrue(m["start_url"].startswith(m["scope"]))
        r = self.client.get(reverse("analytics:dashboard") + "?days=28&traffic=all")
        self.assertEqual(r.context["summary"]["visitors"], 3)
        self.assertEqual(r.context["summary"]["saved_rate"], 0)  # opened a tool, nobody saved a file yet
        csv = self.client.get(reverse("analytics:dashboard") + "?format=csv")
        self.assertEqual(csv["Content-Type"], "text/csv")
        self.assertEqual(len(csv.content.decode().strip().splitlines()), 1 + Event.objects.count())
        rows = list(csvlib.DictReader(csv.content.decode().splitlines()))
        bot = [r for r in rows if r["kind"] == "pageview" and r["real_browser"] == "0"]
        self.assertEqual(len(bot), 1)
        self.assertEqual(sum(r["real_browser"] == "1" for r in rows), len(rows) - 1)

    def test_saved_rate_errors_and_launch_links_on_dashboard(self, _):
        for ip in ("193.2.5.1", "193.2.5.2"):
            self.get("/tools/merge-pdf/?ref=hn", ip=ip)
            self.beacon({"k": "view", "p": "/tools/merge-pdf/"}, ip=ip)
        self.beacon({"k": "click", "n": "Save Merge PDF", "p": "/tools/merge-pdf/"}, ip="193.2.5.1")
        self.beacon({"k": "error", "n": "unreadable", "p": "/tools/merge-pdf/"}, ip="193.2.5.2")
        self.get("/", ip="193.2.5.3")  # no tool opened, no script: not in the rate
        self.client.force_login(User.objects.create_user("m", password="x", is_staff=True))
        r = self.client.get(reverse("analytics:dashboard"))
        s = r.context["summary"]
        self.assertEqual((s["savers"], s["tool_visitors"], s["saved_rate"], s["errors"]), (1, 2, 50, 1))
        merge = next(t for t in r.context["tool_rows"] if t["title"] == "Merge PDF")
        self.assertEqual((merge["saved_rate"], merge["errors"]), (50, 1))
        viewer = next(t for t in r.context["tool_rows"] if t["title"] == "PDF Metadata Viewer")
        self.assertIsNone(viewer["saved_rate"])
        self.assertEqual([(c["label"], c["v"]) for c in r.context["campaigns"]], [("hn", 2)])
        self.assertContains(r, "Saved a file")
        self.assertContains(r, "unreadable")

    def test_error_categories_sent_by_the_tools_are_accepted(self, _):
        """Every category the browser code can send is in Event.ERROR_NAMES (else it is dropped)."""
        import re
        from pathlib import Path
        js = Path(__file__).resolve().parent.parent / "static" / "js"
        sources = [p.read_text() for p in [*js.glob("trustpdf-*.js"), *(js / "tools").glob("*.js")]]
        names = set()
        for text in sources:
            names.update(re.findall(r'category: "([a-z-]+)"', text))
        core = (js / "trustpdf-core.js").read_text()
        body = core[core.index("function errorCategory"):core.index("function showError")]
        names.update(re.findall(r'return "([a-z-]+)";', body))
        self.assertGreater(len(names), 10)
        self.assertEqual(names - set(Event.ERROR_NAMES), set())
        self.beacon({"k": "error", "n": "wrong-password", "p": "/tools/unlock-pdf/"})
        self.beacon({"k": "error", "n": "a message with file data", "p": "/tools/unlock-pdf/"})
        self.assertEqual(list(Event.objects.filter(kind="error").values_list("name", flat=True)), ["wrong-password"])

    def test_proxy_forwarded_ip(self, _):
        self.get("/", ip="127.0.0.1", HTTP_X_FORWARDED_FOR="10.9.9.9, 193.2.1.10")
        self.assertEqual(Event.objects.get().city, "Ljubljana")


@override_settings(**TEST_SETTINGS)
class HelperTests(TestCase):
    def test_parse_ua(self):
        self.assertEqual(tracking.parse_ua(PHONE), ("Safari", "iOS", "mobile"))
        self.assertEqual(tracking.parse_ua(UA), ("Chrome", "Windows", "desktop"))

    def test_dur(self):
        self.assertEqual(dur(42), "42 s")
        self.assertEqual(dur(185), "3 min 05 s")
        self.assertEqual(dur(None), "–")

    def test_client_ip_unix_socket(self):
        from django.test import RequestFactory
        rf = RequestFactory()
        # gunicorn on a unix socket: REMOTE_ADDR is empty, nginx sets X-Real-IP
        req = rf.get("/", REMOTE_ADDR="", HTTP_X_REAL_IP="193.2.1.10")
        self.assertEqual(tracking.client_ip(req), "193.2.1.10")
        # public peer address: forwarded headers are not trusted
        req = rf.get("/", REMOTE_ADDR="193.2.1.11", HTTP_X_REAL_IP="1.2.3.4")
        self.assertEqual(tracking.client_ip(req), "193.2.1.11")

    def test_client_ip_behind_cloudflare(self):
        """Cloudflare -> nginx (restores the visitor from CF-Connecting-IP, sets X-Real-IP) -> unix socket.

        The visitor can put anything in X-Forwarded-For; Cloudflare keeps it and appends the real
        address. Only X-Real-IP (or the last X-Forwarded-For entry, added by our own nginx) counts."""
        from django.test import RequestFactory
        rf = RequestFactory()
        cf = dict(REMOTE_ADDR="", HTTP_CF_CONNECTING_IP="193.2.1.10",
                  HTTP_X_FORWARDED_FOR="6.6.6.6, 193.2.1.10, 193.2.1.10")
        self.assertEqual(tracking.client_ip(rf.get("/", HTTP_X_REAL_IP="193.2.1.10", **cf)), "193.2.1.10")
        self.assertEqual(tracking.client_ip(rf.get("/", **cf)), "193.2.1.10")  # X-Real-IP missing
        self.assertEqual(tracking.client_ip(rf.get("/", REMOTE_ADDR="unix:/run/trustpdf.sock",
                                                   HTTP_X_REAL_IP="193.2.1.10")), "193.2.1.10")
        # The dashboard's setup check notices an nginx that passes on Cloudflare's own address.
        self.assertFalse(tracking.diagnostics(rf.get("/", HTTP_X_REAL_IP="193.2.1.10", **cf))["cloudflare_mismatch"])
        self.assertTrue(tracking.diagnostics(rf.get("/", HTTP_X_REAL_IP="172.70.1.1", **cf))["cloudflare_mismatch"])

    def test_client_network(self):
        from django.test import RequestFactory
        for ip, expected in [("193.2.1.10", "193.2.1.10"), ("2001:db8:1:2:aaaa::9", "2001:db8:1:2::"),
                             ("::ffff:193.2.1.10", "193.2.1.10"), ("nonsense", "nonsense")]:
            req = RequestFactory().get("/", REMOTE_ADDR="", HTTP_X_REAL_IP=ip)
            self.assertEqual(tracking.client_network(req), expected)

    def test_failed_geoip_download_leaves_nothing_behind(self):
        import gzip
        import io
        import tempfile
        from pathlib import Path
        from django.core.management import CommandError, call_command
        cut_off = gzip.compress(bytes(range(256)) * 9000)[:-300]
        for body in (b"not gzip at all", cut_off):
            answer = mock.MagicMock(status_code=200, raw=io.BytesIO(body))
            answer.__enter__.return_value = answer
            answer.__exit__.return_value = False
            with tempfile.TemporaryDirectory() as folder, \
                    override_settings(ANALYTICS_GEOIP_PATH=f"{folder}/geo.mmdb"), \
                    mock.patch("requests.get", return_value=answer):
                with self.assertRaises(CommandError):
                    call_command("update_geoip")
                self.assertEqual(list(Path(folder).iterdir()), [])

    def test_example_secret_key_is_refused(self):
        import os
        import subprocess
        import sys
        from django.conf import settings
        run = subprocess.run([sys.executable, "-c", "import trustpdf.settings"], cwd=settings.BASE_DIR, capture_output=True,
                             text=True, env={**os.environ, "SECRET_KEY": "change-me", "DEBUG": "False"})
        self.assertIn("still the example value", run.stderr)

    def test_locate_without_database(self):
        with override_settings(ANALYTICS_GEOIP_PATH="/nonexistent/x.mmdb"):
            self.assertEqual(tracking.locate("8.8.8.8"), ("", "", ""))


@override_settings(**TEST_SETTINGS)
class ShortPeriodTests(TestCase):
    """"Last 24 hours" is a rolling window; "1 day" is a calendar day. Both chart per hour."""

    def setUp(self):
        self.client.force_login(User.objects.create_user("m", password="x", is_staff=True))
        now = timezone.now()
        for ago, v in [(timedelta(minutes=5), "a"), (timedelta(hours=20), "b"), (timedelta(hours=30), "c")]:
            Event.objects.create(ts=now - ago, kind="pageview", path="/", visitor=v, session=v)
            Event.objects.create(ts=now - ago, kind=Event.PING, path="/", visitor=v, session=v)

    def test_last_24_hours(self):
        r = self.client.get(reverse("analytics:dashboard") + "?days=24h")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.context["summary"]["visitors"], 2)
        self.assertEqual(r.context["prev_summary"]["visitors"], 1)
        self.assertIsNone(r.context["next"])
        self.assertIn(len(r.context["daily"]), (24, 25))
        self.assertEqual(sum(d["visitors"] for d in r.context["daily"]), 2)
        self.assertContains(r, "Visitors per hour")
        self.assertContains(r, '<option value="24h" selected>')
        back = self.client.get(reverse("analytics:dashboard") + "?days=24h&end=" + str(r.context["prev"].end))
        self.assertEqual(back.context["summary"]["visitors"], 1)
        self.assertIsNotNone(back.context["next"])

    def test_one_day_is_today_by_hour(self):
        r = self.client.get(reverse("analytics:dashboard") + "?days=1")
        today = timezone.localdate()
        expected = Event.objects.filter(kind="pageview", ts__date=today).values("visitor").distinct().count()
        self.assertEqual(r.context["summary"]["visitors"], expected)
        self.assertEqual(len(r.context["daily"]), 24)
        self.assertContains(r, "(today so far)")


@override_settings(**TEST_SETTINGS)
class AdminPathTests(TestCase):
    """Admin and dashboard under the secret ADMIN_PATH; login locked after 3 failures."""

    def setUp(self):
        from django.conf import settings
        self.base = f"/{settings.ADMIN_PATH}/"
        self.user = User.objects.create_user("m", password="right-pass", is_staff=True, is_superuser=True)

    def get(self, path, **headers):
        return self.client.get(path, REMOTE_ADDR="127.0.0.1", HTTP_USER_AGENT=UA, **headers)

    @override_settings(ADMIN_PATH="s3cret-path")
    def test_secret_path_only(self):
        from django.urls import clear_url_caches
        import importlib, trustpdf.urls, analytics.urls
        importlib.reload(analytics.urls); importlib.reload(trustpdf.urls); clear_url_caches()
        try:
            self.assertEqual(self.get("/admin/").status_code, 404)
            self.assertEqual(self.get("/analytics/").status_code, 404)
            self.assertEqual(self.get("/s3cret-path/analytics/").status_code, 302)  # to the login
            self.client.force_login(self.user)
            self.assertEqual(self.get("/s3cret-path/").status_code, 200)
            self.assertEqual(self.get("/s3cret-path/analytics/").status_code, 200)
        finally:
            with override_settings(ADMIN_PATH="admin"):
                importlib.reload(analytics.urls); importlib.reload(trustpdf.urls); clear_url_caches()

    def test_beacon_stays_public(self):
        r = self.client.post("/analytics/e/", '{"k":"click","n":"x","p":"/"}', content_type="text/plain",
                             REMOTE_ADDR="127.0.0.1", HTTP_X_REAL_IP="193.2.1.10", HTTP_USER_AGENT=UA)
        self.assertEqual(r.status_code, 204)

    def login(self, password, ip="193.2.1.10"):
        return self.client.post(self.base + "login/", {"username": "m", "password": password},
                                REMOTE_ADDR="127.0.0.1", HTTP_X_REAL_IP=ip, HTTP_USER_AGENT=UA)

    def test_lockout_after_three_failures(self):
        for _ in range(3):
            self.login("wrong")
        self.assertEqual(self.login("right-pass").status_code, 429)        # locked, even with the password
        self.assertEqual(self.login("right-pass", ip="84.1.1.1").status_code, 302)  # other IP still works

    def test_lockout_cannot_be_dodged_with_forged_forwarded_for(self):
        for i in range(3):
            self.client.post(self.base + "login/", {"username": "m", "password": "wrong"}, REMOTE_ADDR="",
                             HTTP_X_REAL_IP="193.2.1.10", HTTP_X_FORWARDED_FOR=f"10.0.0.{i}, 193.2.1.10",
                             HTTP_USER_AGENT=UA)
        r = self.client.post(self.base + "login/", {"username": "m", "password": "right-pass"}, REMOTE_ADDR="",
                             HTTP_X_REAL_IP="193.2.1.10", HTTP_X_FORWARDED_FOR="10.9.9.9, 193.2.1.10",
                             HTTP_USER_AGENT=UA)
        self.assertEqual(r.status_code, 429)

    def test_lockout_cannot_be_dodged_with_ipv6_addresses(self):
        for i in range(3):
            self.login("wrong", ip=f"2001:db8:1:2::{i + 1}")
        self.assertEqual(self.login("right-pass", ip="2001:db8:1:2::99").status_code, 429)

    def test_export_all(self):
        self.client.force_login(self.user)
        Event.objects.create(ts=timezone.now() - timedelta(days=200), kind="pageview", path="/", visitor="a", session="b")
        Event.objects.create(kind="pageview", path="/", visitor="a", session="c")
        r = self.get(self.base + "analytics/?format=csv&all=1")
        self.assertIn("trustpdf-analytics-all.csv", r["Content-Disposition"])
        self.assertEqual(len(r.content.decode().strip().splitlines()), 3)
        r = self.get(self.base + "analytics/?format=csv")
        self.assertEqual(len(r.content.decode().strip().splitlines()), 2)

    def test_export_neutralises_formulas(self):
        # Click names and referrers come from visitors; a spreadsheet must not run them.
        self.client.force_login(self.user)
        Event.objects.create(kind="click", name="=HYPERLINK(\"https://x.example\")", path="/",
                             referrer="@sum(1)", visitor="a", session="c")
        r = self.get(self.base + "analytics/?format=csv&all=1")
        row = list(csvlib.DictReader(r.content.decode().splitlines()))[0]
        self.assertEqual(row["name"], "'=HYPERLINK(\"https://x.example\")")
        self.assertEqual(row["referrer"], "'@sum(1)")
        self.assertEqual(row["path"], "/")
